// Minimal dependency-free WebSocket client (RFC 6455).
// TVs use self-signed certificates on their LAN websocket ports, so TLS
// verification is disabled for these connections only.
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export class WSClient extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null;
    this.open = true;
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed());
    socket.on('error', (e) => { this.emit('error', e); this._closed(); });
  }

  _closed() {
    if (!this.open) return;
    this.open = false;
    this.emit('close');
  }

  _onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      let mask = null;
      if (masked) { if (this.buf.length < off + 4) return; mask = this.buf.subarray(off, off + 4); off += 4; }
      if (this.buf.length < off + len) return;
      let payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this._frame(fin, op, payload);
    }
  }

  _frame(fin, op, payload) {
    if (op === 0x8) { try { this._send(0x8, Buffer.alloc(0)); } catch {} this.socket.end(); this._closed(); return; }
    if (op === 0x9) { this._send(0xA, payload); return; }
    if (op === 0xA) return;
    if (op === 0x1 || op === 0x2) {
      if (fin) return this.emit('message', op === 0x1 ? payload.toString('utf8') : payload);
      this.frag = { op, parts: [payload] };
      return;
    }
    if (op === 0x0 && this.frag) {
      this.frag.parts.push(payload);
      if (fin) {
        const all = Buffer.concat(this.frag.parts);
        const o = this.frag.op; this.frag = null;
        this.emit('message', o === 0x1 ? all.toString('utf8') : all);
      }
    }
  }

  _send(op, data) {
    if (!this.open) throw new Error('websocket closed');
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const len = payload.length;
    let header;
    if (len < 126) { header = Buffer.alloc(2); header[1] = 0x80 | len; }
    else if (len < 65536) { header = Buffer.alloc(4); header[1] = 0x80 | 126; header.writeUInt16BE(len, 2); }
    else { header = Buffer.alloc(10); header[1] = 0x80 | 127; header.writeBigUInt64BE(BigInt(len), 2); }
    header[0] = 0x80 | op;
    const mask = crypto.randomBytes(4);
    const out = Buffer.alloc(len);
    for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
    this.socket.write(Buffer.concat([header, mask, out]));
  }

  send(text) { this._send(0x1, text); }
  close() { if (this.open) { try { this._send(0x8, Buffer.alloc(0)); } catch {} this.socket.end(); this._closed(); } }
  // For a connection that stopped answering (e.g. the TV lost power): drop it without a goodbye.
  terminate() { this.socket.destroy(); this._closed(); }
}

export function connectWS(url, { timeout = 6000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const secure = u.protocol === 'wss:';
    const port = Number(u.port || (secure ? 443 : 80));
    const key = crypto.randomBytes(16).toString('base64');
    let done = false;
    const fail = (e) => { if (!done) { done = true; clearTimeout(t); try { sock.destroy(); } catch {} reject(e); } };
    const sock = secure
      ? tls.connect({ host: u.hostname, port, rejectUnauthorized: false })
      : net.connect({ host: u.hostname, port });
    // Remote key presses are tiny writes: send each one at once instead of batching them.
    sock.setNoDelay(true);
    const t = setTimeout(() => fail(new Error(`timeout connecting to ${u.host}`)), timeout);
    sock.once(secure ? 'secureConnect' : 'connect', () => {
      sock.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    let head = Buffer.alloc(0);
    const onData = (d) => {
      head = Buffer.concat([head, d]);
      const idx = head.indexOf('\r\n\r\n');
      if (idx < 0) return;
      sock.off('data', onData);
      const status = head.subarray(0, idx).toString().split('\r\n')[0];
      if (!/ 101 /.test(status)) return fail(new Error(`handshake failed: ${status}`));
      done = true; clearTimeout(t);
      const ws = new WSClient(sock);
      const rest = head.subarray(idx + 4);
      resolve(ws);
      if (rest.length) setImmediate(() => ws._onData(rest));
    };
    sock.on('data', onData);
    sock.once('error', fail);
    sock.once('close', () => fail(new Error('connection closed during handshake')));
  });
}
