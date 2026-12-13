import dgram from 'node:dgram';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const DATA_DIR = process.env.DATA_DIR || path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- persistent JSON store ----------
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');

export const DEFAULT_CONFIG = {
  port: 8890,
  gameNight: { url: '', lgAppId: 'com.gamenight.tv', samsungAppId: '' },
  rooms: [
    {
      id: 'living', name: 'Living Room', type: 'lg', host: '192.168.1.208', mac: '',
      model: 'OLED65CXPUA', notes: 'LG CX, webOS 5, rooted. Wired, static IP.',
      lg: { clientKey: '' },
      ssh: { user: 'root', port: 22, keyFile: '/data/ssh/id_ed25519', password: '' },
      cxHome: { appId: 'com.gathin.tvhome', dir: '/media/developer/apps/usr/palm/applications/com.gathin.tvhome' },
      favorites: [], hidden: []
    },
    {
      id: 'bedroom', name: 'Bedroom', type: 'samsung', host: '', mac: '',
      model: 'QN65Q60TAF', notes: 'Samsung Q60T (2020, Tizen 5.5). Wi-Fi.',
      samsung: { token: '' }, favorites: [], hidden: []
    },
    {
      id: 'spare', name: 'Spare Room', type: 'samsung-legacy', host: '', mac: '',
      model: 'UN55JU6500', notes: 'Samsung JU6500 (2015, Tizen 2.3). Wi-Fi, PIN pairing. Firmware 1580: above the 1480 limit of the public SamyGO root.',
      samsung: { token: '', sessionId: '' }, favorites: [], hidden: []
    }
  ]
};

function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    out[k] = (k in base && typeof base[k] === 'object' && !Array.isArray(base[k]) && base[k] !== null)
      ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function loadConfig() {
  let cfg = structuredClone(DEFAULT_CONFIG);
  try {
    const saved = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const rooms = (saved.rooms || []).map((r) => {
      const def = DEFAULT_CONFIG.rooms.find((d) => d.id === r.id);
      return def ? deepMerge(def, r) : r;
    });
    cfg = deepMerge(cfg, { ...saved, rooms: rooms.length ? rooms : cfg.rooms });
  } catch { /* first run */ }
  return cfg;
}

let saveTimer = null;
export function saveConfig(cfg) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = CONFIG_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
    fs.renameSync(tmp, CONFIG_FILE);
  }, 100);
}

// ---------- network helpers ----------
export function wakeOnLan(mac, { address = '255.255.255.255', port = 9 } = {}) {
  return new Promise((resolve, reject) => {
    const hex = String(mac || '').replace(/[^0-9a-f]/gi, '');
    if (hex.length !== 12) return reject(new Error('No valid MAC address saved for this TV yet'));
    const macBuf = Buffer.from(hex, 'hex');
    const pkt = Buffer.alloc(6 + 16 * 6, 0xff);
    for (let i = 0; i < 16; i++) macBuf.copy(pkt, 6 + i * 6);
    const s = dgram.createSocket('udp4');
    s.once('error', (e) => { s.close(); reject(e); });
    s.bind(() => {
      s.setBroadcast(true);
      let n = 0;
      const blast = () => s.send(pkt, port, address, () => {
        if (++n < 3) setTimeout(blast, 150); else { s.close(); resolve(true); }
      });
      blast();
    });
  });
}

export function tcpProbe(host, port, timeout = 1200) {
  return new Promise((resolve) => {
    if (!host) return resolve(false);
    const s = net.connect({ host, port });
    const t = setTimeout(() => { s.destroy(); resolve(false); }, timeout);
    s.once('connect', () => { clearTimeout(t); s.destroy(); resolve(true); });
    s.once('error', () => { clearTimeout(t); resolve(false); });
  });
}

export function httpRequest(url, { method = 'GET', body, timeout = 4000, headers = {}, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method, headers, rejectUnauthorized: false, timeout }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (raw) return resolve({ status: res.statusCode, headers: res.headers, body: buf });
        const text = buf.toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    req.end();
  });
}

// ---------- ssh (uses the openssh client installed in the container) ----------
export function sshRun(room, command, { input, timeout = 20000, binary = false } = {}) {
  return new Promise((resolve, reject) => {
    const s = room.ssh || {};
    if (!room.host) return reject(new Error('No IP address saved for this TV'));
    const args = [
      '-p', String(s.port || 22),
      '-o', 'ConnectTimeout=6',
      '-o', 'StrictHostKeyChecking=accept-new',
      '-o', `UserKnownHostsFile=${path.join(DATA_DIR, 'ssh', 'known_hosts')}`,
      '-o', 'LogLevel=ERROR'
    ];
    let bin = 'ssh';
    let finalArgs;
    if (s.password) {
      bin = 'sshpass';
      finalArgs = ['-e', 'ssh', ...args, '-o', 'PubkeyAuthentication=no', `${s.user || 'root'}@${room.host}`, command];
    } else {
      if (s.keyFile && fs.existsSync(s.keyFile)) args.push('-i', s.keyFile);
      args.push('-o', 'BatchMode=yes');
      finalArgs = [...args, `${s.user || 'root'}@${room.host}`, command];
    }
    fs.mkdirSync(path.join(DATA_DIR, 'ssh'), { recursive: true });
    const p = spawn(bin, finalArgs, { env: { ...process.env, SSHPASS: s.password || '' } });
    const out = [], err = [];
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('ssh timed out')); }, timeout);
    p.stdout.on('data', (d) => out.push(d));
    p.stderr.on('data', (d) => err.push(d));
    p.on('error', (e) => { clearTimeout(t); reject(new Error(`could not start ${bin}: ${e.message}`)); });
    p.on('close', (code) => {
      clearTimeout(t);
      const stdout = Buffer.concat(out);
      const stderr = Buffer.concat(err).toString().trim();
      if (code !== 0) return reject(new Error(stderr || `ssh exited with code ${code}`));
      resolve(binary ? stdout : stdout.toString('utf8'));
    });
    if (input !== undefined) p.stdin.end(input); else p.stdin.end();
  });
}

export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
