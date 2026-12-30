// Philips Hue HDMI Sync Box: local HTTPS API, pairing, search, polling and "start light sync by itself".
import tls from 'node:tls';
import net from 'node:net';
import http from 'node:http';
import dgram from 'node:dgram';
import { lanInterfaces, sleep } from './util.js';

const ms = (name, def) => Number(process.env[name]) || def; // waits can be shortened by the tests
const POLL = ms('HUE_POLL_MS', 0), AUTO_WAIT = ms('HUE_AUTO_WAIT_MS', 10_000), AUTO_RETRY = ms('HUE_AUTO_RETRY_MS', 5000), PAIR_EVERY = ms('HUE_PAIR_EVERY_MS', 1000);
const MODES = ['video', 'game', 'music'], INTENSITIES = ['subtle', 'moderate', 'high', 'intense'], INPUTS = ['input1', 'input2', 'input3', 'input4'];
const HDMI_APP = /^com\.webos\.app\.hdmi[1-4]$/;
const MISMATCH = 'This is not the Sync Box that was paired. Pair it again.';
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

// An IPv4 address or simple host name, optionally with :port.
export function validHost(v) {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(?::(\d{1,5}))?$/.exec(String(v));
  if (!m || (m[2] && !(m[2] > 0 && m[2] < 65536))) return false;
  return /^[\d.]+$/.test(m[1]) ? net.isIPv4(m[1]) : true;
}

// One request. The certificate is checked against `pin` before anything (the token included) is sent.
function send(address, method, path, { token, pin, body } = {}) {
  return new Promise((resolve, reject) => {
    const [host, port = 443] = String(address).split(':');
    const socket = tls.connect({ host, port: Number(port), rejectUnauthorized: false });
    const done = (err, v) => { clearTimeout(t); socket.destroy(); err ? reject(err) : resolve(v); };
    const t = setTimeout(() => done(new Error('The Sync Box did not answer in time')), 5000);
    socket.on('error', (e) => done(new Error(`Could not reach the Sync Box (${e.code || e.message})`)));
    socket.once('secureConnect', () => {
      const fingerprint = socket.getPeerCertificate().fingerprint256;
      if (pin && fingerprint !== pin) return done(Object.assign(new Error(MISMATCH), { mismatch: true }));
      const data = body ? JSON.stringify(body) : '';
      const headers = { Host: host, Connection: 'close', 'Content-Length': Buffer.byteLength(data) };
      if (data) headers['Content-Type'] = 'application/json';
      if (token) headers.Authorization = `Bearer ${token}`;
      const req = http.request({ createConnection: () => socket, method, path: `/api/v1${path}`, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
          done(null, { status: res.statusCode, json, fingerprint });
        });
      });
      req.on('error', (e) => done(new Error(`Could not reach the Sync Box (${e.code || e.message})`)));
      req.end(data);
    });
  });
}

// Ask the network (mDNS) who is a Sync Box; returns the addresses that answered.
function mdnsSearch(wait = 2500) {
  const name = Buffer.concat([...['_huesync', '_tcp', 'local'].map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);
  const query = Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]), name, Buffer.from([0, 12, 0x80, 1])]);
  const found = new Set(), sockets = [];
  for (const a of lanInterfaces()) {
    try {
      const s = dgram.createSocket('udp4');
      sockets.push(s);
      s.on('error', () => {});
      s.on('message', (msg, from) => { if (msg.includes('_huesync')) found.add(from.address); });
      s.bind(0, a.address, () => { try { s.setMulticastInterface(a.address); s.send(query, 5353, '224.0.0.251', () => {}); } catch {} });
    } catch {}
  }
  return new Promise((resolve) => setTimeout(() => {
    for (const s of sockets) try { s.close(); } catch {}
    resolve([...found]);
  }, wait));
}

export class HueSync {
  constructor(cfg, { save, log, onChange, phones }) {
    Object.assign(this, { cfg, save, log, onChange, phones });
    this.queue = Promise.resolve(); // the box handles few connections: one request at a time
    this.data = null; this.online = null; this.error = ''; this.pairing = null; this.attempt = 0;
    this.lastLinked = null; this.lastApp = null; this.pending = null; this.lastSearch = 0;
    this.byHand = false; this.wasSyncing = false; this.awaySince = 0; // byHand: sync was turned off by a person, so leave it off this.lastSent = '';
    this.wake = () => {};
  }
  get box() { return this.cfg.hue; }
  get paired() { return !!(this.box.host && this.box.token); }

  _send(address, method, path, opts) {
    const p = this.queue.then(() => send(address, method, path, opts));
    this.queue = p.catch(() => {});
    return p;
  }
  // A request to the paired box.
  async request(method, path, body) {
    if (!this.paired) throw bad('No Sync Box is paired yet');
    const { host, token, fingerprint: pin } = this.box;
    const r = await this._send(host, method, path, { token, pin, body });
    if (r.status >= 400 || [1, 2, 3].includes(r.json?.code)) {
      throw new Error(r.status === 401 || [1, 2, 3].includes(r.json?.code)
        ? 'The Sync Box no longer accepts this app. Pair it again.'
        : `The Sync Box said no (${r.json?.message || `error ${r.json?.code ?? r.status}`})`);
    }
    return r.json;
  }

  // What the phone may see: never the token or the certificate fingerprint.
  publicState() {
    const { host, name, room, autoStart } = this.box;
    const x = this.data?.execution || {};
    const mode = MODES.includes(x.mode) ? x.mode : MODES.includes(x.lastSyncMode) ? x.lastSyncMode : 'video';
    return {
      paired: this.paired, host, name, room, autoStart: !!autoStart, pairing: this.pairing,
      online: this.paired ? this.online : null, error: this.online === false ? this.error : '',
      sync: !!x.syncActive, mode, brightness: x.brightness ?? 100, intensity: x[mode]?.intensity || '', source: x.hdmiSource || '',
      inputs: INPUTS.filter((id) => this.data?.hdmi?.[id]).map((id, i) => ({ id, name: this.data.hdmi[id].name || `HDMI ${i + 1}`, status: this.data.hdmi[id].status }))
    };
  }
  emit() {
    const s = this.publicState(), j = JSON.stringify(s);
    if (j !== this.lastSent) { this.lastSent = j; this.onChange(s); }
  }

  async read() {
    try {
      const d = await this.request('GET', '');
      if (!d?.execution) throw new Error('The Sync Box sent an answer this app did not understand');
      if (this.online === false) this.log('Hue Sync Box is answering again');
      this.data = d; this.online = true; this.error = '';
      // Away for a while (powered off with the TV, say): coming back counts as a fresh start.
      if (this.awaySince && Date.now() - this.awaySince > 120_000) { this.byHand = false; this.lastLinked = false; }
      this.awaySince = 0;
      this.watchInput();
      return d;
    } catch (e) {
      if (this.online !== false && this.paired) this.log(`Hue Sync Box is not answering: ${e.message}`);
      this.online = false; this.error = e.message; this.awaySince ||= Date.now();
      throw e;
    } finally { this.emit(); }
  }

  async start() {
    for (;;) {
      if (this.paired) await this.read().catch(() => this.searchAgain().catch(() => {}));
      const wait = POLL || (this.phones() ? 5000 : this.box.autoStart ? 10_000 : 60_000);
      await new Promise((r) => { this.wake = r; setTimeout(r, wait); });
    }
  }
  // The box's address may change: look again (at most every 5 minutes), accepting only the same certificate.
  async searchAgain() {
    if (!this.paired || Date.now() - this.lastSearch < 5 * 60_000) return;
    this.lastSearch = Date.now();
    for (const host of await mdnsSearch()) {
      if (host === this.box.host) continue;
      const r = await this._send(host, 'GET', '', { token: this.box.token, pin: this.box.fingerprint }).catch(() => null);
      if (r?.status === 200) { this.box.host = host; this.save(); this.log(`Hue Sync Box found at ${host}`); this.wake(); return; }
    }
  }
  async find() {
    const list = [];
    for (const host of await mdnsSearch()) {
      const r = await this._send(host, 'GET', '/device').catch(() => null);
      if (r && (r.status === 401 || (r.status === 200 && r.json?.uniqueId))) list.push({ host, name: r.json?.name || 'Sync Box' });
    }
    return list;
  }

  // Pairing waits in the background while the person holds the button on the box.
  pair(host) {
    if (typeof host !== 'string' || !validHost(host.trim())) throw bad('Type the Sync Box address, for example 192.168.1.50');
    const attempt = ++this.attempt;
    this.pairing = 'waiting'; this.emit();
    this._pair(host.trim(), attempt).catch((e) => { if (attempt === this.attempt) { this.pairing = e.message; this.emit(); } });
    return this.publicState();
  }
  async _pair(host, attempt) {
    const until = Date.now() + 60_000;
    let pin, misses = 0;
    while (Date.now() < until) {
      let r;
      try { r = await this._send(host, 'POST', '/registrations', { pin, body: { appName: 'TV Dashboard', instanceName: 'home' } }); misses = 0; }
      catch (e) { if (e.mismatch || ++misses >= 3) throw e; }
      if (attempt !== this.attempt) return;
      if (r) pin = r.fingerprint;
      if (r?.json?.accessToken) {
        Object.assign(this.box, { host, token: r.json.accessToken, registrationId: String(r.json.registrationId || ''), fingerprint: pin, uniqueId: '', name: 'Sync Box' });
        this.save(); // keep the token even if the next request fails
        const d = await this.request('GET', '/device').catch(() => null);
        if (d) { this.box.name = d.name || 'Sync Box'; this.box.uniqueId = d.uniqueId || ''; this.save(); }
        this.data = null; this.online = null; this.lastLinked = null;
        await this.read().catch(() => {});
        this.pairing = 'done'; this.log('Hue Sync Box paired'); this.emit(); this.wake();
        return;
      }
      if (r && r.json?.code !== 16) throw new Error(r.json ? `The Sync Box said no (${r.json.message || `error ${r.json.code ?? r.status}`})` : 'That address does not look like a Sync Box');
      await sleep(PAIR_EVERY);
    }
    this.pairing = 'timeout'; this.emit();
  }

  async forget() {
    this.attempt++; this.cancelAuto();
    if (this.paired && this.box.registrationId) await this.request('DELETE', `/registrations/${encodeURIComponent(this.box.registrationId)}`).catch(() => {});
    Object.assign(this.box, { host: '', token: '', registrationId: '', uniqueId: '', fingerprint: '', name: '', autoStart: false });
    this.data = null; this.online = null; this.pairing = null; this.lastLinked = null;
    this.save(); this.log('Hue Sync Box forgotten'); this.emit();
    return this.publicState();
  }

  async set(body) {
    const checks = {
      syncActive: (v) => typeof v === 'boolean', autoStart: (v) => typeof v === 'boolean',
      mode: (v) => MODES.includes(v), intensity: (v) => INTENSITIES.includes(v), hdmiSource: (v) => INPUTS.includes(v),
      brightness: (v) => Number.isInteger(v) && v >= 0 && v <= 200
    };
    const entries = Object.entries(body || {});
    if (!entries.length) throw bad('Nothing to change');
    for (const [k, v] of entries) if (!Object.hasOwn(checks, k) || !checks[k](v)) throw bad(`Not a valid setting: ${k}`);
    if (!this.paired) throw bad('No Sync Box is paired yet');
    const { autoStart, ...change } = body;
    if (change.syncActive === false) this.cancelAuto();
    if (autoStart !== undefined) {
      this.box.autoStart = autoStart; this.save();
      if (!autoStart) this.cancelAuto();
      this.wake();
    }
    if (Object.keys(change).length) {
      await this.request('PUT', '/execution', change);
      await this.read().catch(() => {});
      // The box accepted it, even if it has not caught up in what it reports yet.
      const x = this.data?.execution;
      if (x) {
        const { intensity, ...rest } = change;
        Object.assign(x, rest, rest.mode ? { syncActive: true } : null); // picking a mode starts sync
        if (rest.syncActive === false) this.byHand = true; else if (x.syncActive) this.byHand = false;
        this.wasSyncing = !!x.syncActive;
        const mode = this.publicState().mode;
        if (intensity) x[mode] = { ...x[mode], intensity };
      }
    }
    this.emit();
    return this.publicState();
  }

  // ---------- start light sync by itself (only ever on a change, never continuously) ----------
  linked(d = this.data) { return d?.hdmi?.[d.execution?.hdmiSource]?.status === 'linked'; }
  watchInput() {
    const now = this.linked(), before = this.lastLinked, x = this.data.execution;
    this.lastLinked = now;
    // Stopped while the picture is still there = turned off by hand (here or in the Hue app).
    // That holds until the PlayStation goes off or sync is turned on again.
    if (!now || x.syncActive) this.byHand = false;
    else if (this.wasSyncing && x.mode === 'passthrough') this.byHand = true;
    this.wasSyncing = !!x.syncActive;
    if (before === false && now) this.trigger();
  }
  // The TV's status, for the room the box is in.
  tvStatus(s) {
    if (s.online && !s.appId) return; // could not read what is on screen this time
    const app = s.online ? s.appId : '', before = this.lastApp;
    this.lastApp = app;
    if (before !== null && HDMI_APP.test(app) && !HDMI_APP.test(before)) this.trigger();
  }
  cancelAuto() { this.pending = null; }
  async trigger() {
    if (!this.paired || !this.box.autoStart || this.pending || this.byHand) return;
    const job = this.pending = {};
    let tries = 0;
    try {
      await sleep(AUTO_WAIT);
      while (this.pending === job) {
        const d = await this.read();
        if (this.pending !== job || (this.byHand && !tries)) return;
        const x = d.execution;
        if (x.syncActive) { if (tries) this.log('Light sync did not start by itself, so it was turned on'); return; }
        if (!this.linked(d) && x.mode !== 'powersave') return;
        if (tries === 3) { this.log('Light sync did not start, even after trying to turn it on'); return; }
        tries++;
        await this.request('PUT', '/execution', { syncActive: true });
        await sleep(AUTO_RETRY);
      }
    } catch (e) { this.log(`Could not start light sync: ${e.message}`); }
    finally { if (this.pending === job) this.pending = null; }
  }
}
