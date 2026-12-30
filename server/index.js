// TV Dashboard: one place to control and customize every TV in the house.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, flushConfig, configWarning, httpRequest } from './util.js';
import { LGDriver } from './drivers/lg.js';
import { SamsungDriver, KNOWN_APPS } from './drivers/samsung.js';
import { SamsungLegacyDriver } from './drivers/samsung-legacy.js';
import { CxHome } from './cxhome.js';
import { discover, matchRoom } from './discovery.js';
import { HueSync } from './huesync.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const cfg = loadConfig();
const PORT = Number(process.env.PORT || cfg.port || 8890);
const PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const VERSION = process.env.APP_VERSION || JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const save = () => saveConfig(cfg);
saveConfig(cfg);

// ---------- log + live events ----------
const logLines = [];
const clients = new Set();
function log(msg) {
  const line = `${new Date().toLocaleTimeString()}  ${msg}`;
  logLines.push(line); if (logLines.length > 200) logLines.shift();
  console.log(line);
  broadcast('log', line);
}
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(payload);
}

// ---------- drivers ----------
const drivers = new Map();
function driverFor(room) {
  const existing = drivers.get(room.id);
  if (existing && existing.kind === room.type) return existing.d;
  existing?.d.close_?.();
  const D = room.type === 'lg' ? LGDriver : room.type === 'samsung-legacy' ? SamsungLegacyDriver : SamsungDriver;
  const d = new D(room, save, log);
  drivers.set(room.id, { kind: room.type, d });
  return d;
}
const roomById = (id) => cfg.rooms.find((r) => r.id === id);
// Drop the TV connection so the next command reconnects (new IP, type or pairing).
function resetDriver(room) { drivers.get(room.id)?.d.close_?.(); drivers.delete(room.id); }

// Rooms restarting right now: { until, down }. Cleared once the TV has gone away and come back.
const rebooting = {};
function trackReboot(room, s) {
  const rb = rebooting[room.id];
  if (!rb) return;
  if (!s.online) rb.down = true;
  if (rb.down && s.online) {
    delete rebooting[room.id]; delete appCache[room.id];
    log(`${room.name}: back after the reboot`);
  } else if (Date.now() > rb.until) {
    delete rebooting[room.id];
    log(`${room.name}: ${rb.down ? 'not back 4 minutes after the reboot. Try Power, or the TV\'s own remote' : 'never went offline, so the reboot may not have happened'}`);
  } else s.rebooting = true;
}

const hue = new HueSync(cfg, { save, log, onChange: (s) => broadcast('hue', s), phones: () => clients.size });

const statusCache = {};
async function refresh(room) {
  let s;
  try {
    s = await driverFor(room).status();
    if (s.online && s.paired) await warmApps(room);
    s.appName = s.appId ? appName(room, s.appId) : '';
  } catch (e) {
    s = { online: false, power: 'unknown', error: e.message };
  }
  trackReboot(room, s);
  if (room.id === cfg.hue.room) hue.tvStatus(s);
  const prev = statusCache[room.id];
  const { updated, ...prevBody } = prev || {};
  s.updated = Date.now();
  statusCache[room.id] = s;
  // Only tell the phones when something actually changed.
  if (!prev || JSON.stringify(prevBody) !== JSON.stringify({ ...s, updated: undefined })) broadcast('status', { id: room.id, status: s });
  return s;
}

const appCache = {};
const SYSTEM_NAMES = { 'com.webos.app.home': 'Home', 'com.webos.app.livetv': 'Live TV', 'com.webos.app.browser': 'Web Browser',
  'com.webos.app.hdmi1': 'HDMI 1', 'com.webos.app.hdmi2': 'HDMI 2', 'com.webos.app.hdmi3': 'HDMI 3', 'com.webos.app.hdmi4': 'HDMI 4',
  'com.gathin.tvhome': 'CX Home', 'com.gamenight.tv': 'Game Night' };
function appName(room, id) {
  return appCache[room.id]?.find((a) => a.id === id)?.title || KNOWN_APPS[id] || SYSTEM_NAMES[id] || id;
}
// fetch each TV's app list once it is reachable, so names show without opening the Apps tab
// (after a failure, wait 5 minutes before asking again so status checks stay quick)
const warmFailedAt = {};
async function warmApps(room) {
  if (appCache[room.id] || !driverFor(room).capabilities.apps || Date.now() - (warmFailedAt[room.id] || 0) < 5 * 60_000) return;
  try { appCache[room.id] = await driverFor(room).apps(); } catch { warmFailedAt[room.id] = Date.now(); }
}

// Check every TV every 8 s while a phone has the app open, otherwise every 30 s (4 s during a reboot).
// Opening the app wakes the loop so it starts from fresh status.
let lastPoll = 0, wakePoll = () => {};
async function pollLoop() {
  for (;;) {
    await Promise.all(cfg.rooms.map(refresh));
    lastPoll = Date.now();
    await new Promise((r) => { wakePoll = r; setTimeout(r, Object.keys(rebooting).length ? 4000 : clients.size ? 8000 : 30000); });
  }
}

// Re-find TVs whose IP is unknown or stale (DHCP), every few minutes.
// A search already running is shared rather than started twice.
let lastAutoDiscover = 0, discovering = null;
function autoDiscover(force = false) {
  if (discovering) return discovering;
  const needs = cfg.rooms.some((r) => !r.host || statusCache[r.id]?.online === false);
  if (!force && (!needs || Date.now() - lastAutoDiscover < 5 * 60_000)) return Promise.resolve(null);
  lastAutoDiscover = Date.now();
  discovering = (async () => {
    const found = await discover(cfg.rooms.map((r) => r.host));
    let changed = false;
    for (const dev of found) {
      const room = matchRoom(cfg.rooms, dev);
      if (!room) continue;
      if (room.host !== dev.ip) {
        log(`${room.name}: found at ${dev.ip}${room.host ? ` (was ${room.host})` : ''}`);
        room.host = dev.ip; resetDriver(room); changed = true;
      }
      if (dev.mac && !room.mac) { room.mac = dev.mac; changed = true; }
      if (dev.type !== room.type && room.type !== 'lg') { room.type = dev.type; changed = true; }
    }
    if (changed) save();
    return found;
  })().finally(() => { discovering = null; });
  return discovering;
}
setInterval(() => autoDiscover().catch(() => {}), 60_000);

// ---------- sleep timer ----------
// Kept in the config (room.sleepAt), so it survives container updates.
const sleepWarned = {};
function setSleep(room, at) {
  if (at) room.sleepAt = at; else delete room.sleepAt;
  delete sleepWarned[room.id];
  save();
  broadcast('sleep', { id: room.id, sleepAt: at || 0 });
}
const cancelSleep = (room) => { if (room.sleepAt) { setSleep(room, 0); log(`${room.name}: sleep timer cancelled`); } };
async function runSleepTimer(room) {
  const at = room.sleepAt, left = at - Date.now();
  try {
    if (left < -10 * 60_000) { setSleep(room, 0); log(`${room.name}: sleep timer was missed while the server was off; the TV was left alone`); return; }
    if (left > 0) {
      if (left <= 60_000 && !sleepWarned[room.id]) {
        sleepWarned[room.id] = true;
        const d = driverFor(room);
        if (d.capabilities.toast && statusCache[room.id]?.online) await d.toast('Turning off in 1 minute').catch((e) => log(`${room.name}: ${e.message}`));
      }
      return;
    }
    const s = await refresh(room);
    if (room.sleepAt !== at) return; // changed while we were asking
    // Never send power to a TV that is already off: on Samsung the key would turn it on.
    const on = s.online && !['standby', 'off'].includes(s.power);
    if (on) await driverFor(room).powerOff();
    if (room.sleepAt === at) setSleep(room, 0);
    log(`${room.name}: sleep timer finished${on ? ', TV turned off' : '; the TV was already off'}`);
    setTimeout(() => refresh(room), 3000);
  } catch (e) {
    log(`${room.name}: sleep timer could not turn the TV off: ${e.message}`);
    if (room.sleepAt === at) setSleep(room, 0);
  }
}
let sleepBusy = false;
async function sleepTick() {
  if (sleepBusy) return;
  sleepBusy = true;
  try { await Promise.all(cfg.rooms.filter((r) => r.sleepAt).map(runSleepTimer)); }
  finally { sleepBusy = false; }
}

// ---------- sanitizing ----------
function publicRoom(r) {
  const d = driverFor(r);
  return {
    id: r.id, name: r.name, type: r.type, host: r.host, mac: r.mac, model: r.model, notes: r.notes,
    favorites: r.favorites || [], favoriteNames: Object.fromEntries((r.favorites || []).map((id) => [id, appName(r, id)])), hidden: r.hidden || [], capabilities: d.capabilities,
    sleepAt: r.sleepAt || 0,
    paired: r.type === 'lg' ? !!r.lg?.clientKey : !!r.samsung?.token,
    ssh: r.ssh ? { user: r.ssh.user, port: r.ssh.port, keyFile: r.ssh.keyFile, hasPassword: !!r.ssh.password } : undefined,
    cxHome: r.cxHome, status: statusCache[r.id] || null
  };
}

// ---------- auth (optional) ----------
const SECRET = crypto.createHash('sha256').update('tvdash:' + PASSWORD).digest('hex');
function authed(req) {
  if (!PASSWORD) return true;
  const c = /tvdash=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1];
  return c === SECRET;
}

// ---------- http helpers ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
const VOLUME_KEYS = new Set(['volup', 'voldown', 'mute']);
const soon = {};
// One status check shortly after the last of a burst of presses (volume), instead of one per press.
function refreshSoon(room, ms = 700) { clearTimeout(soon[room.id]); soon[room.id] = setTimeout(() => refresh(room), ms); }
function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}
async function readBody(req) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > 2_000_000) throw new Error('body too large'); chunks.push(c); }
  const t = Buffer.concat(chunks).toString();
  if (!t) return {};
  try { return JSON.parse(t); } catch { return Object.fromEntries(new URLSearchParams(t)); }
}
// Files are re-checked on every load but only re-sent when they changed (ETag), so the app
// opens quickly and still picks up a new version straight after an update.
function serveStatic(req, res, file) {
  const p = path.join(PUBLIC, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
  const st = p.startsWith(PUBLIC + path.sep) && fs.statSync(p, { throwIfNoEntry: false });
  if (!st || st.isDirectory()) return send(res, 404, { error: 'not found' });
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const headers = { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ETag: etag };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); return res.end(); }
  res.writeHead(200, headers);
  fs.createReadStream(p).pipe(res);
}

// ---------- Game Night ----------
// The installed app if there is one, otherwise the web address in the TV's browser.
function gameNightAvailable(room) {
  const gn = cfg.gameNight || {};
  if (room.type === 'lg') return !!(gn.lgAppId || gn.url);
  if (room.type === 'samsung') return !!(gn.samsungAppId || gn.url);
  return false;
}
async function launchGameNight(room) {
  const d = driverFor(room); const gn = cfg.gameNight || {};
  if (room.type === 'samsung-legacy') throw new Error('This TV cannot open apps over the network');
  const appId = room.type === 'lg' ? gn.lgAppId : gn.samsungAppId;
  if (appId) return d.launch(appId);
  if (gn.url) return d.openUrl(gn.url);
  throw new Error(room.type === 'samsung'
    ? 'Set the Game Night URL in Settings so Samsung TVs can open it in the browser'
    : 'Set the Game Night app ID or web address in Settings');
}

// ---------- routes ----------
async function route(req, res, url) {
  const p = url.pathname;
  const m = /^\/api\/rooms\/([\w-]+)(?:\/(.+))?$/.exec(p);

  if (p === '/api/state' && req.method === 'GET') {
    return send(res, 200, { rooms: cfg.rooms.map(publicRoom), gameNight: cfg.gameNight, log: logLines.slice(-50), version: VERSION, hue: hue.publicState() });
  }
  if (p === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ version: VERSION, status: statusCache, sleep: Object.fromEntries(cfg.rooms.map((r) => [r.id, r.sleepAt || 0])), hue: hue.publicState() })}\n\n`);
    clients.add(res);
    if (Date.now() - lastPoll > 4000) wakePoll();
    hue.wake();
    const ka = setInterval(() => res.write(': ka\n\n'), 20000);
    req.on('close', () => { clients.delete(res); clearInterval(ka); });
    return;
  }
  if (p === '/api/discover' && req.method === 'POST') {
    log('Searching the network for TVs…');
    const found = (await autoDiscover(true)) || [];
    const rooms = cfg.rooms.map(publicRoom);
    log(`Search finished: ${found.length} TV${found.length === 1 ? '' : 's'} found`);
    cfg.rooms.forEach((r) => refresh(r));
    return send(res, 200, { found: found.map((f) => ({ ...f, room: matchRoom(cfg.rooms, f)?.id || null })), rooms });
  }
  if (p === '/api/settings' && req.method === 'PATCH') {
    const b = await readBody(req);
    if (b.gameNight) cfg.gameNight = { ...cfg.gameNight, ...b.gameNight };
    save(); return send(res, 200, { gameNight: cfg.gameNight });
  }
  if (p === '/api/hue' && req.method === 'GET') return send(res, 200, hue.publicState());
  if (p === '/api/hue/find' && req.method === 'POST') return send(res, 200, { found: await hue.find() });
  if (p === '/api/hue/pair' && req.method === 'POST') return send(res, 200, hue.pair((await readBody(req)).host));
  if (p === '/api/hue/set' && req.method === 'POST') return send(res, 200, await hue.set(await readBody(req)));
  if (p === '/api/hue/forget' && req.method === 'POST') return send(res, 200, await hue.forget());
  if (p === '/api/all' && req.method === 'POST') {
    const b = await readBody(req);
    const results = await Promise.all(cfg.rooms.map(async (room) => {
      try {
        const d = driverFor(room);
        if (b.action === 'off') cancelSleep(room);
        if (b.action === 'off') { if (!statusCache[room.id]?.online) return { id: room.id, skipped: 'already off' }; await d.powerOff(); }
        else if (b.action === 'on') await d.powerOn();
        else if (b.action === 'toast') {
          if (!d.capabilities.toast) return { id: room.id, skipped: "can't show messages" };
          if (!statusCache[room.id]?.online && !(await refresh(room)).online) return { id: room.id, skipped: 'is off or not answering' };
          await d.toast(b.message);
        }
        else if (b.action === 'gamenight') await launchGameNight(room);
        else if (b.action === 'mute') await d.key('mute');
        return { id: room.id, ok: true };
      } catch (e) { return { id: room.id, error: e.message }; }
    }));
    log(`All TVs → ${b.action}: ${results.map((r) => `${roomById(r.id).name} ${r.ok ? 'ok' : r.skipped || r.error}`).join(', ')}`);
    setTimeout(() => cfg.rooms.forEach(refresh), 2500);
    return send(res, 200, { results });
  }
  if (p === '/api/version') return send(res, 200, { version: VERSION });
  if (p === '/api/log') return send(res, 200, { log: logLines });

  if (!m) return send(res, 404, { error: 'not found' });
  const room = roomById(m[1]);
  if (!room) return send(res, 404, { error: 'unknown room' });
  const d = driverFor(room);
  const action = m[2] || '';
  const body = req.method === 'GET' ? {} : await readBody(req);

  switch (`${req.method} ${action}`) {
    case 'GET ': return send(res, 200, publicRoom(room));
    case 'PATCH ': {
      const before = `${room.host}|${room.type}`;
      for (const k of ['name', 'host', 'mac', 'model', 'notes', 'favorites', 'hidden']) if (k in body) room[k] = body[k];
      if (body.type && ['lg', 'samsung', 'samsung-legacy'].includes(body.type)) room.type = body.type;
      if (body.ssh && room.ssh) {
        for (const k of ['user', 'port', 'keyFile']) if (k in body.ssh) room.ssh[k] = body.ssh[k];
        if (typeof body.ssh.password === 'string') room.ssh.password = body.ssh.password;
      }
      if (body.resetPairing) { if (room.lg) room.lg.clientKey = ''; if (room.samsung) { room.samsung.token = ''; room.samsung.sessionId = ''; } }
      save();
      // Reconnect only when the connection itself changed: pinning or reordering apps keeps it open.
      if (body.resetPairing || `${room.host}|${room.type}` !== before) { resetDriver(room); refresh(room); }
      return send(res, 200, publicRoom(room));
    }
    case 'POST refresh': return send(res, 200, await refresh(room));
    case 'POST key':
      await d.key(body.key);
      if (VOLUME_KEYS.has(body.key)) refreshSoon(room);
      return send(res, 200, { ok: true });
    case 'POST power': {
      const a = body.action || 'toggle';
      const st = statusCache[room.id] || {};
      let r;
      if (a === 'screenOff') r = await d.screenOff();
      else if (a === 'screenOn' || (a === 'toggle' && st.online && st.power === 'screen-off')) r = await d.screenOn();
      else if (a === 'on' || (a === 'toggle' && !(st.online && st.power === 'on'))) r = await d.powerOn();
      else { r = await d.powerOff(); cancelSleep(room); }
      log(`${room.name}: power ${a}`);
      setTimeout(() => refresh(room), 3000); setTimeout(() => refresh(room), 12000);
      return send(res, 200, r || { ok: true });
    }
    case 'POST sleep': {
      const n = body.minutes;
      if (typeof n !== 'number' || !(n >= 0 && n <= 480)) return send(res, 400, { error: 'Pick a time between 0 and 480 minutes' });
      setSleep(room, n ? Date.now() + Math.round(n * 60_000) : 0);
      log(`${room.name}: ${n ? `sleep timer set for ${n} min` : 'sleep timer cancelled'}`);
      return send(res, 200, { sleepAt: room.sleepAt || 0 });
    }
    case 'POST reboot': {
      if (!d.capabilities.reboot) return send(res, 400, { error: 'This TV cannot be rebooted over the network' });
      if (rebooting[room.id]) return send(res, 409, { error: `${room.name} is already rebooting` });
      rebooting[room.id] = { until: Date.now() + 4 * 60_000, down: false };
      try {
        const r = await d.reboot();
        log(`${room.name}: rebooting${r.via === 'telnet' ? ' (over telnet, because SSH did not work)' : ''}`);
        wakePoll();
        return send(res, 200, r);
      } catch (e) { delete rebooting[room.id]; refresh(room); throw e; }
    }
    case 'POST volume': { const r = await d.setVolume(body.value); refreshSoon(room, 1200); return send(res, 200, r); }
    case 'GET apps': {
      const apps = await d.apps();
      appCache[room.id] = apps;
      return send(res, 200, { apps });
    }
    case 'POST launch': {
      await d.launch(body.id, body.params);
      log(`${room.name}: opened ${appName(room, body.id)}`);
      setTimeout(() => refresh(room), 2500);
      return send(res, 200, { ok: true });
    }
    case 'POST gamenight': await launchGameNight(room); log(`${room.name}: opened Game Night`); return send(res, 200, { ok: true });
    case 'GET inputs': return send(res, 200, { inputs: await d.inputs() });
    case 'POST input': await d.switchInput(body.id); return send(res, 200, { ok: true });
    case 'POST text': return send(res, 200, await d.text(body.text, body.enter));
    case 'POST toast': await d.toast(body.message); log(`${room.name}: message "${body.message}"`); return send(res, 200, { ok: true });
    case 'POST url': await d.openUrl(body.url); return send(res, 200, { ok: true });
    case 'GET preview': {
      const img = await d.preview();
      res.writeHead(200, { 'Content-Type': img.type, 'Cache-Control': 'no-store' });
      return res.end(img.body);
    }
    case 'POST pair': {
      log(`${room.name}: pairing started, check the TV`);
      return send(res, 200, await d.pair());
    }
    case 'POST pair/pin': return send(res, 200, await d.pairPin(body.pin));
    case 'GET img': {
      const u = new URL(url.searchParams.get('u'));
      if (u.hostname !== room.host) return send(res, 400, { error: 'image must come from this TV' });
      const r = await httpRequest(u.href, { raw: true });
      res.writeHead(r.status, { 'Content-Type': r.headers['content-type'] || 'image/png', 'Cache-Control': 'max-age=86400' });
      return res.end(r.body);
    }
    // On-TV home page data (used by /tv/<room> and the Samsung launcher app)
    case 'GET home': {
      let apps = appCache[room.id];
      if (!apps && d.capabilities.apps) { try { apps = await d.apps(); appCache[room.id] = apps; } catch { apps = []; } }
      apps = apps || [];
      const fav = room.favorites || [];
      const hidden = new Set(room.hidden || []);
      const byId = new Map(apps.map((a) => [a.id, a]));
      const tiles = fav.length
        ? fav.map((id) => byId.get(id) || { id, title: appName(room, id) })
        : apps.filter((a) => !hidden.has(a.id) && !a.system);
      return send(res, 200, { room: room.name, tiles, gameNight: gameNightAvailable(room) });
    }
  }

  // ---------- CX Home (Living Room) ----------
  if (action.startsWith('cxhome')) {
    if (room.type !== 'lg' || !room.cxHome) return send(res, 400, { error: 'CX Home is only on the LG' });
    const cx = new CxHome(room, d);
    const sub = action.slice('cxhome'.length);
    if (req.method === 'GET' && sub === '') return send(res, 200, await cx.read());
    if (req.method === 'PUT' && sub === '/entries') { const r = await cx.saveEntries(body.entries); log(`${room.name}: CX Home tiles saved (backup ${r.backup})`); return send(res, 200, r); }
    if (req.method === 'PUT' && sub === '/raw') { const r = await cx.saveRaw(body.text); log(`${room.name}: CX Home apps.js saved (backup ${r.backup})`); return send(res, 200, r); }
    if (req.method === 'POST' && sub === '/add') { const r = await cx.addApp(body.appId, body.title); log(`${room.name}: added ${r.entry.title || body.appId} to CX Home`); return send(res, 200, r); }
    if (req.method === 'POST' && sub === '/restore') { const r = await cx.restore(body.name); log(`${room.name}: CX Home restored from ${body.name} (previous tiles kept as ${r.backup})`); return send(res, 200, r); }
    if (req.method === 'POST' && sub === '/reload') return send(res, 200, await cx.reload());
    const im = /^\/icon\/([\w.\-]+)$/.exec(sub);
    if (req.method === 'GET' && im) { const b = await cx.iconFile(im[1]); res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=3600' }); return res.end(b); }
  }
  return send(res, 404, { error: 'unknown action' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'x'}`);
  try {
    // Docker health check: no login needed, no work done.
    if (url.pathname === '/healthz') return send(res, 200, 'ok', 'text/plain');
    if (!PASSWORD && url.pathname.startsWith('/login')) { res.writeHead(302, { Location: '/' }); return res.end(); }
    if (PASSWORD && url.pathname === '/login' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.password === PASSWORD) {
        res.writeHead(302, { 'Set-Cookie': `tvdash=${SECRET}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`, Location: '/' });
        return res.end();
      }
      res.writeHead(302, { Location: '/login.html?bad=1' }); return res.end();
    }
    const tvPage = /^\/tv\/([\w-]+)\/?$/.exec(url.pathname);
    const openToTv = tvPage || /^\/api\/rooms\/[\w-]+\/(home|launch|gamenight|img)$/.test(url.pathname);
    if (openToTv) {
      // the Samsung launcher app runs from its own origin on the TV
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    }
    if (!authed(req) && !url.pathname.startsWith('/login') && !openToTv && url.pathname !== '/brands.js' && !/\.(css|svg|png|ico|webmanifest)$/.test(url.pathname)) {
      if (url.pathname.startsWith('/api/')) return send(res, 401, { error: 'login required' });
      res.writeHead(302, { Location: '/login.html' }); return res.end();
    }
    if (url.pathname.startsWith('/api/')) return await route(req, res, url);
    if (tvPage) return serveStatic(req, res, 'tv.html');
    if (url.pathname === '/') return serveStatic(req, res, 'index.html');
    return serveStatic(req, res, url.pathname.slice(1));
  } catch (e) {
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
    else res.end();
  }
});

server.listen(PORT, () => {
  log(`TV Dashboard v${VERSION} running on port ${PORT}`);
  if (configWarning) log(configWarning);
  pollLoop();
  hue.start();
  setInterval(sleepTick, Number(process.env.SLEEP_TICK_MS) || 5000);
  if (cfg.rooms.some((r) => !r.host)) setTimeout(() => autoDiscover(true).catch((e) => log(`Search failed: ${e.message}`)), 2000);
});

// Stop at once when Docker/Portainer asks (otherwise every update waits 10 s for a forced kill),
// writing any setting that is still waiting to be saved.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    flushConfig();
    for (const { d } of drivers.values()) try { d.close_?.(); } catch {}
    process.exit(0);
  });
}
