// Sleep timer and Hue Sync Box: mock TVs + a mock box, driven through the HTTP API.
import { spawn, execSync } from 'node:child_process';
import https from 'node:https';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { startMocks, events } from './mock-tvs.js';

const stop = startMocks();
const dataDir = fs.mkdtempSync('/tmp/tvdash-extras-');
const cert = (n) => {
  execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${dataDir}/${n}.key -out ${dataDir}/${n}.crt -days 1 -subj /CN=box 2>/dev/null`);
  return { key: fs.readFileSync(`${dataDir}/${n}.key`), cert: fs.readFileSync(`${dataDir}/${n}.crt`) };
};

// ---------- mock Sync Box ----------
const BOX = '127.0.0.4:8443', TOKEN = 'secret-box-token';
const box = { seen: [], waits: 2, execution: { mode: 'video', syncActive: false, hdmiSource: 'input1', brightness: 100, lastSyncMode: 'video', video: { intensity: 'moderate' } },
  hdmi: { input1: { name: 'PlayStation 5', status: 'plugged' }, input2: { name: 'Switch', status: 'unplugged' } } };
const boxSrv = https.createServer(cert('one'), (req, res) => {
  let t = ''; req.on('data', (d) => { t += d; });
  req.on('end', () => {
    const body = t ? JSON.parse(t) : null, auth = req.headers.authorization || '';
    box.seen.push({ method: req.method, url: req.url, auth, body });
    const reply = (code, j) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(j ? JSON.stringify(j) : ''); };
    if (req.method === 'POST' && req.url === '/api/v1/registrations') {
      assert.equal(auth, '');
      return box.waits-- > 0 ? reply(400, { code: 16, message: 'Invalid State' }) : reply(200, { registrationId: '7', accessToken: TOKEN });
    }
    if (auth !== `Bearer ${TOKEN}`) return reply(401, { code: 2 });
    if (req.url === '/api/v1/device') return reply(200, { name: 'Sync Box', uniqueId: 'ABC', deviceType: 'HSB1' });
    if (req.method === 'PUT' && req.url === '/api/v1/execution') { Object.assign(box.execution, body); return reply(200); }
    if (req.method === 'DELETE') return reply(200);
    reply(200, { device: { name: 'Sync Box' }, execution: box.execution, hdmi: box.hdmi });
  });
});
boxSrv.listen(8443, '127.0.0.4');
const starts = () => box.seen.filter((x) => x.method === 'PUT' && x.body.syncActive === true).length;

// A timer that ran out long ago (server was off): it must be dropped without touching the TV.
fs.writeFileSync(`${dataDir}/config.json`, JSON.stringify({ rooms: [
  { id: 'living', host: '127.0.0.2' }, { id: 'bedroom', host: '127.0.0.3', sleepAt: Date.now() - 3600_000 }, { id: 'spare', host: '' }] }));
const srv = spawn('node', ['server/index.js'], { env: { ...process.env, DATA_DIR: dataDir, PORT: '18892',
  HUE_POLL_MS: '150', HUE_AUTO_WAIT_MS: '300', HUE_AUTO_RETRY_MS: '200', HUE_PAIR_EVERY_MS: '100', SLEEP_TICK_MS: '150' }, stdio: ['ignore', 'pipe', 'inherit'] });
let out = ''; srv.stdout.on('data', (d) => { out += d; });
const B = 'http://127.0.0.1:18892';
const call = async (p, body) => {
  const r = await fetch(B + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
const ok = (name) => console.log('  ✓', name);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what) => { for (let i = 0; i < 80; i++) { if (await fn()) return; await wait(100); } throw new Error(`timed out: ${what}`); };
const room = async (id) => (await call('/api/state')).body.rooms.find((r) => r.id === id);
const turnOffs = () => events.filter((e) => e[1] === 'ssap://system/turnOff').length;

try {
  await until(() => out.includes('running'), 'server start');

  // ---------- sleep timer ----------
  await until(async () => !(await room('bedroom')).sleepAt, 'overdue timer cleared');
  assert.ok(!events.some((e) => e[2]?.DataOfCmd === 'KEY_POWER'));
  ok('Overdue sleep timer is cleared without touching the TV');
  let r = await call('/api/rooms/living/pair', {}); assert.equal(r.status, 200);
  await call('/api/rooms/living/refresh', {});
  for (const minutes of [-1, 481, '30', null]) assert.equal((await call('/api/rooms/living/sleep', { minutes })).status, 400, String(minutes));
  r = await call('/api/rooms/living/sleep', { minutes: 30 }); assert.equal(r.status, 200);
  assert.ok(Math.abs((await room('living')).sleepAt - Date.now() - 30 * 60_000) < 5000);
  r = await call('/api/rooms/living/sleep', { minutes: 0 }); assert.equal(r.body.sleepAt, 0);
  await call('/api/rooms/living/sleep', { minutes: 30 });
  await call('/api/rooms/living/power', { action: 'off' }); assert.equal((await room('living')).sleepAt, 0);
  ok('Sleep timer set, cancel, validation; turning the TV off cancels it');
  let before = turnOffs();
  await call('/api/rooms/living/sleep', { minutes: 0.02 });
  await until(() => turnOffs() === before + 1, 'timer power off');
  await until(async () => !(await room('living')).sleepAt, 'timer cleared');
  assert.ok(events.some((e) => e[2]?.message === 'Turning off in 1 minute'));
  ok('Sleep timer warns on the TV, then turns it off');
  await stop.lgDown(); before = turnOffs();
  await call('/api/rooms/living/sleep', { minutes: 0.01 });
  await until(async () => !(await room('living')).sleepAt, 'timer cleared with TV off');
  assert.equal(turnOffs(), before);
  await stop.lgUp();
  ok('No power command when the TV is already off');

  // ---------- Hue Sync Box ----------
  assert.equal((await call('/api/hue')).body.paired, false);
  assert.equal((await call('/api/hue/set', { syncActive: true })).status, 400);
  assert.equal((await call('/api/hue/pair', { host: 'http://x/y' })).status, 400);
  r = await call('/api/hue/pair', { host: BOX }); assert.equal(r.body.pairing, 'waiting');
  await until(async () => (await call('/api/hue')).body.pairing === 'done', 'pairing');
  assert.equal(box.seen.filter((x) => x.url === '/api/v1/registrations').length, 3);
  r = await call('/api/hue'); assert.equal(r.body.paired, true); assert.equal(r.body.online, true); assert.equal(r.body.inputs[0].name, 'PlayStation 5');
  ok('Pairing waits through "invalid state", then succeeds');
  await wait(300); // settings are written a moment after they change
  const fp = JSON.parse(fs.readFileSync(`${dataDir}/config.json`, 'utf8')).hue.fingerprint;
  for (const p of ['/api/state', '/api/hue']) {
    const s = JSON.stringify((await call(p)).body);
    assert.ok(fp && !s.includes(TOKEN) && !s.includes(fp), p);
  }
  assert.ok(!out.includes(TOKEN));
  ok('Token and fingerprint are never sent to the browser or logged');

  r = await call('/api/hue/set', { syncActive: true }); assert.equal(r.body.sync, true); assert.equal(box.execution.syncActive, true);
  r = await call('/api/hue/set', { syncActive: false }); assert.equal(r.body.sync, false);
  r = await call('/api/hue/set', { mode: 'game', brightness: 150 }); assert.equal(r.body.mode, 'game'); assert.equal(box.execution.brightness, 150);
  const puts = box.seen.filter((x) => x.method === 'PUT').length;
  for (const b of [{ mode: 'disco' }, { brightness: 201 }, { brightness: 10.5 }, { syncActive: 'yes' }, { intensity: 'max' }, { hdmiSource: 'input9' }, { token: 'x' }, {}]) {
    assert.equal((await call('/api/hue/set', b)).status, 400, JSON.stringify(b));
  }
  assert.equal(box.seen.filter((x) => x.method === 'PUT').length, puts);
  ok('Sync on/off, mode, brightness; bad values rejected with 400');

  // auto start: once on not-linked -> linked, and a manual off stays off
  await call('/api/hue/set', { autoStart: true });
  await wait(600);
  let n = starts();
  box.hdmi.input1.status = 'linked';
  await until(() => starts() === n + 1, 'auto start');
  await until(() => out.includes('did not start by itself'), 'auto start log');
  await call('/api/hue/set', { syncActive: false }); n = starts();
  await wait(1200);
  assert.equal(starts(), n); assert.equal(box.execution.syncActive, false);
  box.hdmi.input1.status = 'plugged'; await wait(500);
  box.hdmi.input1.status = 'linked'; await wait(100);
  await call('/api/hue/set', { syncActive: false }); n = starts();
  await wait(1000);
  assert.equal(starts(), n);
  ok('Auto start fires once when the PlayStation comes on and does not fight a manual off');
  // the TV switching to an HDMI input is also a start signal, but not after sync was turned off by hand
  const show = async (id) => { await call('/api/rooms/living/launch', { id }); await call('/api/rooms/living/refresh', {}); };
  await show('com.webos.app.home'); await show('com.webos.app.hdmi1');
  await wait(1000);
  assert.equal(starts(), n);
  await call('/api/hue/set', { syncActive: true }); await wait(300);
  Object.assign(box.execution, { syncActive: false, mode: 'powersave' }); // the box dropped it, not a person
  await wait(300); n = starts();
  await show('com.webos.app.home'); await show('com.webos.app.hdmi1');
  await until(() => starts() === n + 1, 'auto start from the TV');
  await wait(500);
  ok('Auto start also fires when the TV switches to HDMI, unless sync was turned off by hand');

  // another certificate on the same address: refused before the token is sent
  await call('/api/hue/set', { autoStart: false });
  boxSrv.setSecureContext(cert('two'));
  await wait(300); const seen = box.seen.length;
  r = await call('/api/hue/set', { syncActive: true });
  assert.equal(r.status, 500); assert.match(r.body.error, /not the Sync Box that was paired/);
  await wait(400);
  assert.equal(box.seen.length, seen);
  ok('Different certificate is refused and the token is never sent to it');

  r = await call('/api/hue/forget', {}); assert.equal(r.body.paired, false);
  await wait(200);
  assert.equal(JSON.parse(fs.readFileSync(`${dataDir}/config.json`, 'utf8')).hue.token, '');
  ok('Forget clears the saved box');
  r = await call('/api/hue/find', {}); assert.equal(r.status, 200); assert.ok(Array.isArray(r.body.found));
  ok('Search answers even with nothing to find');
  console.log('\nAll tests passed');
} catch (e) {
  console.error('\nFAILED:', e); console.error(out.split('\n').slice(-25).join('\n')); process.exitCode = 1;
} finally { srv.kill(); stop(); boxSrv.close(); fs.rmSync(dataDir, { recursive: true, force: true }); }
