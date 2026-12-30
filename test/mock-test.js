// End-to-end test: starts mock TVs + the dashboard, drives the HTTP API.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { startMocks, events } from './mock-tvs.js';
import { parseCatalog, serializeCatalog } from '../server/cxhome.js';

const stop = startMocks();
const dataDir = fs.mkdtempSync('/tmp/tvdash-data-');
fs.writeFileSync(`${dataDir}/config.json`, JSON.stringify({ rooms: [
  { id: 'living', host: '127.0.0.2', ssh: { telnetPort: 2323 } }, { id: 'bedroom', host: '127.0.0.3' }, { id: 'spare', host: '' }] }));
// Stand-in for the ssh client: logs the command it was given; refuses while the "down" file exists.
fs.mkdirSync(`${dataDir}/bin`);
fs.writeFileSync(`${dataDir}/bin/ssh`, `#!/bin/sh
[ -e "${dataDir}/ssh-down" ] && { echo "connect to host: Connection refused" >&2; exit 255; }
for a; do :; done; printf '%s\\n' "$a" >> "${dataDir}/ssh.log"; echo TVDASH_OK
`, { mode: 0o755 });
const srv = spawn('node', ['server/index.js'], { env: { ...process.env, PATH: `${dataDir}/bin:${process.env.PATH}`, DATA_DIR: dataDir, PORT: '18890' }, stdio: ['ignore', 'pipe', 'inherit'] });
let out = ''; srv.stdout.on('data', (d) => { out += d; });
const B = 'http://127.0.0.1:18890';
const call = async (p, body, method) => {
  const r = await fetch(B + p, { method: method || (body ? 'POST' : 'GET'), headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, body: ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()), ct };
};
const ok = (name) => console.log('  ✓', name);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  for (let i = 0; i < 40 && !out.includes('running'); i++) await wait(100);

  // catalog parser (comments, unquoted keys, marker comment)
  const src = `// header\nwindow.TV_APPS = [\n  { id: "a", title: "A", icon: "icons/a.png" }, // CX_HOME_GAMENIGHT_TILE\n  {"id":"b","title":"B [x]","icon":"icons/b.png"}\n];\nwindow.OTHER = 1;\n`;
  const c = parseCatalog(src);
  assert.equal(c.parsed, true); assert.equal(c.entries.length, 2); assert.deepEqual(c.keys, { id: 'id', title: 'title', icon: 'icon' });
  const re = serializeCatalog(src, c.span, [...c.entries, { id: 'c', title: 'C' }]);
  assert.ok(re.startsWith('// header\nwindow.TV_APPS = [') && re.endsWith('];\nwindow.OTHER = 1;\n'));
  assert.equal(parseCatalog(re).entries.length, 3);
  ok('CX Home catalog parse/serialize keeps surrounding code');

  // LG: pair, status, keys, apps, launch, volume, inputs, preview, toast
  let r = await call('/api/rooms/living/pair', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await wait(300);
  const cfg = JSON.parse(fs.readFileSync(`${dataDir}/config.json`, 'utf8'));
  assert.equal(cfg.rooms.find((x) => x.id === 'living').lg.clientKey, 'mock-lg-key');
  ok('LG pairing stores client key');
  r = await call('/api/rooms/living/refresh', {});
  assert.equal(r.body.online, true); assert.equal(r.body.appId, 'com.webos.app.home'); assert.equal(r.body.volume, 12);
  ok('LG status: online, foreground app, volume');
  r = await call('/api/rooms/living/key', { key: 'up' }); assert.equal(r.status, 200);
  await call('/api/rooms/living/key', { key: 'ok' });
  await wait(150);
  assert.deepEqual(events.filter((e) => e[0] === 'lg-pointer').map((e) => e[1]), ['name:UP', 'name:ENTER']);
  ok('LG remote keys go over pointer socket');
  await call('/api/rooms/living/key', { key: 'mute' });
  assert.ok(events.some((e) => e[1] === 'ssap://audio/setMute' && e[2].mute === true));
  r = await call('/api/rooms/living/volume', { value: 30 }); assert.equal(r.status, 200);
  ok('LG mute toggle + set volume');
  r = await call('/api/rooms/living/apps');
  assert.equal(r.body.apps.length, 5);
  r = await call('/api/rooms/living/launch', { id: 'org.jellyfin.webos' }); assert.equal(r.status, 200);
  r = await call('/api/rooms/living/gamenight', {}); assert.equal(r.status, 200);
  assert.ok(events.some((e) => e[1] === 'ssap://system.launcher/launch' && e[2].id === 'com.gamenight.tv'));
  ok('LG apps list, launch, Game Night');
  r = await call('/api/rooms/living/inputs'); assert.equal(r.body.inputs[0].label, 'PS5');
  r = await call('/api/rooms/living/preview'); assert.equal(r.status, 200); assert.equal(r.body.length, 500);
  r = await call('/api/rooms/living/toast', { message: 'Dinner!' }); assert.equal(r.status, 200);
  r = await call(`/api/rooms/living/img?u=${encodeURIComponent('http://127.0.0.2:3000/capture.jpg')}`); assert.equal(r.status, 200);
  r = await call(`/api/rooms/living/img?u=${encodeURIComponent('http://example.com/x.png')}`); assert.equal(r.status, 400);
  ok('LG inputs, live preview, toast, icon proxy (only from the TV)');

  // Pinning apps must not drop the TV connection (the next key press would have to reconnect)
  const registers = () => events.filter((e) => e[0] === 'lg-register').length;
  const before = registers();
  r = await call('/api/rooms/living', { favorites: ['org.jellyfin.webos'] }, 'PATCH'); assert.equal(r.status, 200);
  await call('/api/rooms/living/key', { key: 'down' });
  assert.equal(registers(), before);
  ok('Pinning an app keeps the LG connection open');

  // Reboot: over SSH, shown as rebooting until the TV has gone away and come back
  r = await call('/api/rooms/living/reboot', {});
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.via, 'SSH');
  assert.match(fs.readFileSync(`${dataDir}/ssh.log`, 'utf8'), /tvpower\/power\/reboot/);
  r = await call('/api/rooms/living/reboot', {}); assert.equal(r.status, 409);
  r = await call('/api/rooms/living/refresh', {}); assert.equal(r.body.rebooting, true); assert.equal(r.body.online, true);
  await stop.lgDown();
  r = await call('/api/rooms/living/refresh', {}); assert.equal(r.body.rebooting, true); assert.equal(r.body.online, false);
  await stop.lgUp();
  r = await call('/api/rooms/living/refresh', {}); assert.equal(r.body.rebooting, undefined); assert.equal(r.body.online, true);
  ok('LG reboot over SSH; status follows it down and back up');
  // Failsafe Mode: SSH is off, only telnet answers
  fs.writeFileSync(`${dataDir}/ssh-down`, '');
  r = await call('/api/rooms/living/reboot', {});
  assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.via, 'telnet');
  assert.ok(events.some((e) => e[0] === 'lg-telnet' && /tvpower\/power\/reboot/.test(e[1]) && e[1].endsWith('\n')));
  await stop.lgDown(); await call('/api/rooms/living/refresh', {}); await stop.lgUp(); await call('/api/rooms/living/refresh', {});
  await stop.telnetDown();
  r = await call('/api/rooms/living/reboot', {}); assert.equal(r.status, 500); assert.match(r.body.error, /Could not reboot over SSH: .*refused/);
  r = await call('/api/rooms/living/refresh', {}); assert.equal(r.body.rebooting, undefined);
  r = await call('/api/rooms/bedroom/reboot', {}); assert.equal(r.status, 400);
  ok('LG reboot falls back to telnet (Failsafe Mode); clear error when neither works; LG only');

  // Samsung Q60T
  r = await call('/api/rooms/bedroom/pair', {}); assert.equal(r.status, 200, JSON.stringify(r.body));
  await wait(300);
  const cfg2 = JSON.parse(fs.readFileSync(`${dataDir}/config.json`, 'utf8'));
  const bed = cfg2.rooms.find((x) => x.id === 'bedroom');
  assert.equal(bed.samsung.token, '12345678'); assert.equal(bed.type, 'samsung');
  ok('Samsung pairing stores token (Bedroom = Q60T)');
  r = await call('/api/rooms/bedroom/refresh', {});
  assert.equal(r.body.power, 'on'); assert.equal(r.body.appId, '3201907018807'); assert.equal(r.body.appName, 'Netflix');
  assert.equal(r.body.firmware, 'T-KSU2EAKUC-1520.5');
  ok('Samsung status: power, now playing, firmware; MAC learned');
  r = await call('/api/rooms/bedroom/key', { key: 'volup' }); assert.equal(r.status, 200);
  r = await call('/api/rooms/bedroom/apps'); assert.equal(r.body.apps.length, 2);
  r = await call('/api/rooms/bedroom/launch', { id: '111299001912' }); assert.equal(r.status, 200);
  r = await call('/api/rooms/bedroom/text', { text: 'hello', enter: true }); assert.equal(r.status, 200);
  await wait(100);
  assert.ok(events.some((e) => e[0] === 'samsung' && e[2]?.DataOfCmd === 'KEY_VOLUP'));
  assert.ok(events.some((e) => e[2]?.event === 'ed.apps.launch' && e[2].data.appId === '111299001912'));
  assert.ok(events.some((e) => e[2]?.TypeOfRemote === 'SendInputString' && Buffer.from(e[2].Cmd, 'base64').toString() === 'hello'));
  ok('Samsung keys, app list, launch, keyboard text');
  r = await call('/api/rooms/bedroom/gamenight', {}); assert.equal(r.status, 500); assert.match(r.body.error, /Game Night URL/);
  await call('/api/settings', { gameNight: { url: 'http://192.168.1.241:8080' } }, 'PATCH');
  r = await call('/api/rooms/bedroom/gamenight', {}); assert.equal(r.status, 200);
  assert.ok(events.some((e) => e[2]?.data?.appId === 'org.tizen.browser' && e[2].data.metaTag === 'http://192.168.1.241:8080'));
  ok('Samsung Game Night opens the URL in the TV browser');
  r = await call('/api/rooms/bedroom/preview'); assert.equal(r.status, 500);

  // favorites + TV home page
  await call('/api/rooms/bedroom', { favorites: ['111299001912', '3201907018807'] }, 'PATCH');
  r = await call('/api/rooms/bedroom/home');
  assert.deepEqual(r.body.tiles.map((t) => t.title), ['YouTube', 'Netflix']); assert.equal(r.body.gameNight, true);
  r = await fetch(B + '/tv/bedroom'); assert.equal(r.status, 200); assert.match(await r.text(), /Arrows to move/);
  r = await fetch(B + '/api/rooms/bedroom/home', { method: 'OPTIONS' }); assert.equal(r.status, 204);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  ok('Pinned apps drive the TV home page; CORS for the Samsung launcher');

  // Spare Room (2015) without IP: clear errors, no crash
  r = await call('/api/rooms/spare/key', { key: 'up' }); assert.equal(r.status, 500); assert.match(r.body.error, /Pair this TV first/);
  r = await call('/api/rooms/spare/launch', { id: 'x' }); assert.match(r.body.error, /cannot launch apps/);
  r = await call('/api/state'); const spare = r.body.rooms.find((x) => x.id === 'spare');
  assert.equal(spare.type, 'samsung-legacy'); assert.equal(spare.model, 'UN55JU6500'); assert.equal(spare.capabilities.pinPairing, true);
  assert.ok(!JSON.stringify(r.body).includes('12345678') && !JSON.stringify(r.body).includes('mock-lg-key'));
  ok('Spare Room = JU6500 legacy; secrets never sent to the browser');

  r = await call('/api/all', { action: 'toast', message: 'Pizza is here' });
  assert.deepEqual(r.body.results, [{ id: 'living', ok: true }, { id: 'bedroom', skipped: "can't show messages" }, { id: 'spare', skipped: "can't show messages" }]);
  assert.ok(events.some((e) => e[1] === 'ssap://system.notifications/createToast' && e[2].message === 'Pizza is here'));
  ok('Message to every TV: LG shows it, Samsungs are skipped without an error');

  r = await call('/api/all', { action: 'off' });
  assert.ok(events.some((e) => e[1] === 'ssap://system/turnOff'));
  assert.ok(events.some((e) => e[2]?.DataOfCmd === 'KEY_POWER' && e[2].Cmd === 'Press'));
  assert.equal(r.body.results.find((x) => x.id === 'spare').skipped, 'already off');
  ok('All off: LG turnOff, Samsung long-press power, offline TV skipped');

  r = await fetch(B + '/'); assert.match(await r.text(), /TV Dashboard/);
  const etag = r.headers.get('etag'); assert.ok(etag);
  r = await fetch(B + '/app.js', { headers: { 'If-None-Match': 'x' } }); assert.equal(r.status, 200);
  r = await fetch(B + '/', { headers: { 'If-None-Match': etag } }); assert.equal(r.status, 304);
  r = await fetch(B + '/../package.json'); assert.equal(r.status, 404);
  r = await fetch(B + '/healthz'); assert.equal(r.status, 200); assert.equal(await r.text(), 'ok');
  ok('Static files: cached until changed, nothing outside public/; health check');
  console.log('\nAll tests passed');
} catch (e) {
  console.error('\nFAILED:', e); process.exitCode = 1;
} finally { srv.kill(); stop(); }
