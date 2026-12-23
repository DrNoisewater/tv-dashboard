// Fake LG (ws :3000 on 127.0.0.2) and Samsung Q60T (http :8001 + wss :8002 on 127.0.0.3)
// so the drivers and API can be exercised without real TVs.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execSync } from 'node:child_process';

function wsAccept(req, socket, onMsg) {
  const key = req.headers['sec-websocket-key'];
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
  const send = (text) => {
    const p = Buffer.from(text); let hdr;
    if (p.length < 126) hdr = Buffer.from([0x81, p.length]);
    else if (p.length < 65536) { hdr = Buffer.alloc(4); hdr[0] = 0x81; hdr[1] = 126; hdr.writeUInt16BE(p.length, 2); }
    else { hdr = Buffer.alloc(10); hdr[0] = 0x81; hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(p.length), 2); }
    socket.write(Buffer.concat([hdr, p]));
  };
  let buf = Buffer.alloc(0);
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4); const pl = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      const op = buf[0] & 0x0f; buf = buf.subarray(off + 4 + len);
      for (let i = 0; i < pl.length; i++) pl[i] ^= mask[i & 3];
      if (op === 8) { socket.end(); return; }
      if (op === 1) onMsg(pl.toString(), send);
    }
  });
  socket.on('error', () => {});
  return send;
}

export const events = [];

export function startMocks() {
  // ---------- LG ----------
  const lgState = { app: 'com.webos.app.home', volume: 12, muted: false };
  const lg = http.createServer((req, res) => {
    if (req.url.startsWith('/capture')) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(Buffer.alloc(500, 7)); }
    res.writeHead(404); res.end();
  });
  lg.on('upgrade', (req, socket) => {
    if (req.url.startsWith('/pointer')) {
      wsAccept(req, socket, (m) => events.push(['lg-pointer', m.split('\n')[1]]));
      return;
    }
    wsAccept(req, socket, (m, send) => {
      const msg = JSON.parse(m);
      if (msg.type === 'register') {
        events.push(['lg-register']);
        send(JSON.stringify({ type: 'response', id: msg.id, payload: { pairingType: 'PROMPT', returnValue: true } }));
        setTimeout(() => send(JSON.stringify({ type: 'registered', id: msg.id, payload: { 'client-key': 'mock-lg-key' } })), 50);
        return;
      }
      events.push(['lg', msg.uri, msg.payload]);
      const reply = (payload) => send(JSON.stringify({ type: 'response', id: msg.id, payload: { returnValue: true, ...payload } }));
      switch (msg.uri) {
        case 'ssap://com.webos.applicationManager/getForegroundAppInfo': return reply({ appId: lgState.app });
        case 'ssap://com.webos.service.tvpower/power/getPowerState': return reply({ state: 'Active' });
        case 'ssap://audio/getVolume': return reply({ volumeStatus: { volume: lgState.volume, muteStatus: lgState.muted } });
        case 'ssap://audio/setVolume': lgState.volume = msg.payload.volume; return reply({});
        case 'ssap://audio/setMute': lgState.muted = msg.payload.mute; return reply({});
        case 'ssap://com.webos.applicationManager/listLaunchPoints': return reply({ launchPoints: [
          { id: 'youtube.leanback.v4', title: 'YouTube AdFree', icon: 'http://127.0.0.2:3000/icon.png' },
          { id: 'org.jellyfin.webos', title: 'Jellyfin' }, { id: 'com.disney.disneyplus-prod', title: 'Disney+' },
          { id: 'com.gamenight.tv', title: 'Game Night' }, { id: 'com.gathin.tvhome', title: 'CX Home' }] });
        case 'ssap://system.launcher/launch': lgState.app = msg.payload.id; return reply({ id: msg.payload.id });
        case 'ssap://tv/getExternalInputList': return reply({ devices: [{ id: 'HDMI_1', label: 'PS5', connected: true }, { id: 'HDMI_2', label: 'HDMI 2' }] });
        case 'ssap://com.webos.service.networkinput/getPointerInputSocket': return reply({ socketPath: 'ws://127.0.0.2:3000/pointer' });
        case 'ssap://tv/executeOneShot': return reply({ imageUri: 'http://127.0.0.2:3000/capture.jpg' });
        default: return reply({});
      }
    });
  });
  lg.listen(3000, '127.0.0.2');
  const lgSockets = new Set();
  lg.on('connection', (s) => { lgSockets.add(s); s.on('close', () => lgSockets.delete(s)); });
  // Homebrew Channel's root telnet shell (real one is port 23): prompt, echo, then the output
  const telnet = net.createServer((s) => {
    s.on('error', () => {});
    s.write(Buffer.concat([Buffer.from([255, 253, 1, 255, 251, 1]), Buffer.from('\r\n# ')]));
    s.on('data', (d) => {
      events.push(['lg-telnet', d.toString()]);
      s.write(d.toString()); setTimeout(() => s.write('TVDASH_OK\r\n# '), 50);
    });
  });
  telnet.listen(2323, '127.0.0.2');

  // ---------- Samsung Q60T ----------
  const dir = fs.mkdtempSync('/tmp/mockcert-');
  execSync(`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${dir}/k.pem -out ${dir}/c.pem -days 1 -subj /CN=tv 2>/dev/null`);
  const visible = { id: '3201907018807' };
  const rest = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/v2/') return res.end(JSON.stringify({ name: '[TV] Samsung Q60 Series (65)', device: {
      modelName: 'QN65Q60TAFXZA', PowerState: 'on', wifiMac: 'aa:bb:cc:dd:ee:ff', firmwareVersion: 'T-KSU2EAKUC-1520.5', name: '[TV] Bedroom' } }));
    const m = /applications\/(.+)$/.exec(req.url);
    if (m) return res.end(JSON.stringify({ id: m[1], visible: decodeURIComponent(m[1]) === visible.id, running: true }));
    res.end('{}');
  });
  rest.listen(8001, '127.0.0.3');
  const wss = https.createServer({ key: fs.readFileSync(`${dir}/k.pem`), cert: fs.readFileSync(`${dir}/c.pem`) });
  wss.on('upgrade', (req, socket) => {
    const send = wsAccept(req, socket, (m, send) => {
      const msg = JSON.parse(m);
      events.push(['samsung', msg.method, msg.params]);
      if (msg.params?.event === 'ed.installedApp.get') send(JSON.stringify({ event: 'ed.installedApp.get', data: { data: [
        { appId: '3201907018807', name: 'Netflix', app_type: 2 }, { appId: '111299001912', name: 'YouTube', app_type: 2 }] } }));
      if (msg.params?.event === 'ed.apps.launch') visible.id = msg.params.data.appId;
    });
    const hasToken = /token=/.test(req.url);
    setTimeout(() => send(JSON.stringify({ event: 'ms.channel.connect', data: hasToken ? {} : { token: '12345678' } })), hasToken ? 10 : 300);
  });
  wss.listen(8002, '127.0.0.3');
  const stop = () => { lg.close(); telnet.close(); rest.close(); wss.close(); };
  stop.lgDown = () => new Promise((r) => { lg.close(r); for (const s of lgSockets) s.destroy(); });
  stop.lgUp = () => new Promise((r) => lg.listen(3000, '127.0.0.2', r));
  stop.telnetDown = () => new Promise((r) => telnet.close(r));
  return stop;
}
