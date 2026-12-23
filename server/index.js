// TV Dashboard: one place to control and customize every TV in the house.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, httpRequest, sleep } from './util.js';
import { LGDriver } from './drivers/lg.js';
import { SamsungDriver, KNOWN_APPS } from './drivers/samsung.js';
import { SamsungLegacyDriver } from './drivers/samsung-legacy.js';
import { CxHome } from './cxhome.js';
import { discover, matchRoom } from './discovery.js';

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

const statusCache = {};
async function refresh(room) {
  try {
    const s = await driverFor(room).status();
    if (s.online && s.paired) await warmApps(room);
    s.appName = s.appId ? appName(room, s.appId) : '';
    s.updated = Date.now();
    statusCache[room.id] = s;
  } catch (e) {
    statusCache[room.id] = { online: false, power: 'unknown', error: e.message, updated: Date.now() };
  }
  broadcast('status', { id: room.id, status: statusCache[room.id] });
  return statusCache[room.id];
}

const appCache = {};
const SYSTEM_NAMES = { 'com.webos.app.home': 'Home', 'com.webos.app.livetv': 'Live TV', 'com.webos.app.browser': 'Web Browser',
  'com.webos.app.hdmi1': 'HDMI 1', 'com.webos.app.hdmi2': 'HDMI 2', 'com.webos.app.hdmi3': 'HDMI 3', 'com.webos.app.hdmi4': 'HDMI 4',
  'com.gathin.tvhome': 'CX Home', 'com.gamenight.tv': 'Game Night' };
function appName(room, id) {
  return appCache[room.id]?.find((a) => a.id === id)?.title || KNOWN_APPS[id] || SYSTEM_NAMES[id] || id;
}
// fetch each TV's app list once it is reachable, so names show without opening the Apps tab
async function warmApps(room) {
  if (appCache[room.id] || !driverFor(room).capabilities.apps) return;
  try { appCache[room.id] = await driverFor(room).apps(); } catch {}
}

let polling = false;
async function pollLoop() {
  for (;;) {
    if (!polling) {
      polling = true;
      await Promise.all(cfg.rooms.map(refresh));
      polling = false;
    }
    await sleep(clients.size ? 8000 : 30000);
  }
}

// Re-find TVs whose IP is unknown or stale (DHCP), every few minutes.
let lastAutoDiscover = 0;
async function autoDiscover(force = false) {
  const needs = cfg.rooms.some((r) => !r.host || statusCache[r.id]?.online === false);
  if (!force && (!needs || Date.now() - lastAutoDiscover < 5 * 60_000)) return null;
  lastAutoDiscover = Date.now();
  const found = await discover(cfg.rooms.map((r) => r.host));
  for (const dev of found) {
    const room = matchRoom(cfg.rooms, dev);
    if (!room) continue;
    if (room.host !== dev.ip) { log(`${room.name}: found at ${dev.ip}${room.host ? ` (was ${room.host})` : ''}`); room.host = dev.ip; }
    if (dev.mac && !room.mac) room.mac = dev.mac;
    if (dev.type !== room.type && room.type !== 'lg') { room.type = dev.type; }
  }
  save();
  return found;
}
setInterval(() => autoDiscover().catch(() => {}), 60_000);

// ---------- sanitizing ----------
function publicRoom(r) {
  const d = driverFor(r);
  return {
    id: r.id, name: r.name, type: r.type, host: r.host, mac: r.mac, model: r.model, notes: r.notes,
    favorites: r.favorites || [], favoriteNames: Object.fromEntries((r.favorites || []).map((id) => [id, appName(r, id)])), hidden: r.hidden || [], capabilities: d.capabilities,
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
function serveStatic(res, file) {
  const p = path.join(PUBLIC, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
  if (!p.startsWith(PUBLIC) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return send(res, 404, { error: 'not found' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(p).pipe(res);
}

// ---------- Game Night ----------
async function launchGameNight(room) {
  const d = driverFor(room); const gn = cfg.gameNight || {};
  if (room.type === 'lg' && gn.lgAppId) return d.launch(gn.lgAppId);
  if (room.type === 'samsung') {
    if (gn.samsungAppId) return d.launch(gn.samsungAppId);
    if (gn.url) return d.openUrl(gn.url);
    throw new Error('Set the Game Night URL in Settings so Samsung TVs can open it in the browser');
  }
  throw new Error('This TV cannot open apps over the network');
}

// ---------- routes ----------
async function route(req, res, url) {
  const p = url.pathname;
  const m = /^\/api\/rooms\/([\w-]+)(?:\/(.+))?$/.exec(p);

  if (p === '/api/state' && req.method === 'GET') {
    return send(res, 200, { rooms: cfg.rooms.map(publicRoom), gameNight: cfg.gameNight, log: logLines.slice(-50), version: VERSION });
  }
  if (p === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: hello\ndata: ${JSON.stringify(statusCache)}\n\n`);
    clients.add(res);
    const ka = setInterval(() => res.write(': ka\n\n'), 20000);
    req.on('close', () => { clients.delete(res); clearInterval(ka); });
    return;
  }
  if (p === '/api/discover' && req.method === 'POST') {
    log('Searching the network for TVs…');
    const found = await autoDiscover(true);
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
  if (p === '/api/all' && req.method === 'POST') {
    const b = await readBody(req);
    const results = await Promise.all(cfg.rooms.map(async (room) => {
      try {
        const d = driverFor(room);
        if (b.action === 'off') { if (!statusCache[room.id]?.online) return { id: room.id, skipped: 'already off' }; await d.powerOff(); }
        else if (b.action === 'on') await d.powerOn();
        else if (b.action === 'toast') {
          if (!d.capabilities.toast) return { id: room.id, skipped: "can't show messages" };
          if (!statusCache[room.id]?.online && !(await refresh(room)).online) return { id: room.id, skipped: 'is off' };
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
      for (const k of ['name', 'host', 'mac', 'model', 'notes', 'favorites', 'hidden']) if (k in body) room[k] = body[k];
      if (body.type && ['lg', 'samsung', 'samsung-legacy'].includes(body.type)) room.type = body.type;
      if (body.ssh && room.ssh) {
        for (const k of ['user', 'port', 'keyFile']) if (k in body.ssh) room.ssh[k] = body.ssh[k];
        if (typeof body.ssh.password === 'string') room.ssh.password = body.ssh.password;
      }
      if (body.resetPairing) { if (room.lg) room.lg.clientKey = ''; if (room.samsung) { room.samsung.token = ''; room.samsung.sessionId = ''; } }
      drivers.get(room.id)?.d.close_?.(); drivers.delete(room.id);
      save(); refresh(room);
      return send(res, 200, publicRoom(room));
    }
    case 'POST refresh': return send(res, 200, await refresh(room));
    case 'POST key': await d.key(body.key); return send(res, 200, { ok: true });
    case 'POST power': {
      const a = body.action || 'toggle';
      const online = statusCache[room.id]?.online && statusCache[room.id]?.power === 'on';
      let r;
      if (a === 'on' || (a === 'toggle' && !online)) r = await d.powerOn();
      else if (a === 'screenOff') r = await d.screenOff();
      else if (a === 'screenOn') r = await d.screenOn();
      else r = await d.powerOff();
      log(`${room.name}: power ${a}`);
      setTimeout(() => refresh(room), 3000); setTimeout(() => refresh(room), 12000);
      return send(res, 200, r || { ok: true });
    }
    case 'POST volume': return send(res, 200, await d.setVolume(body.value));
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
      return send(res, 200, { room: room.name, tiles, gameNight: !!(cfg.gameNight?.url || cfg.gameNight?.samsungAppId || room.type === 'lg') });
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
    if (req.method === 'POST' && sub === '/restore') { const r = await cx.restore(body.name); log(`${room.name}: CX Home restored from ${body.name}`); return send(res, 200, r); }
    if (req.method === 'POST' && sub === '/reload') return send(res, 200, await cx.reload());
    const im = /^\/icon\/([\w.\-]+)$/.exec(sub);
    if (req.method === 'GET' && im) { const b = await cx.iconFile(im[1]); res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=3600' }); return res.end(b); }
  }
  return send(res, 404, { error: 'unknown action' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'x'}`);
  try {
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
    if (!authed(req) && !url.pathname.startsWith('/login') && !openToTv && !/\.(css|svg|png|ico|webmanifest)$/.test(url.pathname)) {
      if (url.pathname.startsWith('/api/')) return send(res, 401, { error: 'login required' });
      res.writeHead(302, { Location: '/login.html' }); return res.end();
    }
    if (url.pathname.startsWith('/api/')) return await route(req, res, url);
    if (tvPage) return serveStatic(res, 'tv.html');
    if (url.pathname === '/') return serveStatic(res, 'index.html');
    return serveStatic(res, url.pathname.slice(1));
  } catch (e) {
    if (!res.headersSent) send(res, 500, { error: e.message });
    else res.end();
  }
});

server.listen(PORT, () => {
  log(`TV Dashboard v${VERSION} running on port ${PORT}`);
  pollLoop();
  if (cfg.rooms.some((r) => !r.host)) setTimeout(() => autoDiscover(true).catch((e) => log(`Search failed: ${e.message}`)), 2000);
});
