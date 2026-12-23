// Samsung 2015 J-series driver (Spare Room JU6500): encrypted, PIN-paired
// remote via a small Python helper. Keys only: these TVs expose no app list,
// volume level, text input or screen capture over the network.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpRequest, tcpProbe, wakeOnLan } from '../util.js';

const HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../helper/samsung_legacy.py');

let helper = null, seq = 0;
const pending = new Map();
function failAll(msg) { for (const p of pending.values()) p.reject(new Error(msg)); pending.clear(); }
function startHelper() {
  const p = spawn(process.env.PYTHON || 'python3', [HELPER], { stdio: ['pipe', 'pipe', 'inherit'] });
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const r = JSON.parse(line); const w = pending.get(r.id);
        if (w) { pending.delete(r.id); r.ok ? w.resolve(r.result) : w.reject(new Error(r.error)); } } catch {}
    }
  });
  // A helper that died must not take the server down with a broken-pipe error.
  p.stdin.on('error', () => {});
  p.on('exit', () => { if (helper === p) { helper = null; failAll('helper stopped'); } });
  p.on('error', (e) => { if (helper === p) { helper = null; failAll(`Could not start the 2015 Samsung helper: ${e.message}`); } });
  return p;
}
function helperCall(msg, timeout = 45000) {
  helper ||= startHelper();
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { pending.delete(id); reject(new Error('TV did not answer')); }, timeout);
    pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
    helper.stdin.write(JSON.stringify({ id, ...msg }) + '\n');
  });
}

const KEYMAP = { up: 'KEY_UP', down: 'KEY_DOWN', left: 'KEY_LEFT', right: 'KEY_RIGHT', ok: 'KEY_ENTER',
  back: 'KEY_RETURN', home: 'KEY_CONTENTS', menu: 'KEY_MENU', settings: 'KEY_TOOLS', info: 'KEY_INFO',
  play: 'KEY_PLAY', pause: 'KEY_PAUSE', stop: 'KEY_STOP', rewind: 'KEY_REWIND', ffwd: 'KEY_FF',
  volup: 'KEY_VOLUP', voldown: 'KEY_VOLDOWN', mute: 'KEY_MUTE', chup: 'KEY_CHUP', chdown: 'KEY_CHDOWN',
  exit: 'KEY_EXIT', source: 'KEY_SOURCE', power: 'KEY_POWEROFF', red: 'KEY_RED', green: 'KEY_GREEN',
  yellow: 'KEY_YELLOW', blue: 'KEY_CYAN', hdmi: 'KEY_HDMI', tv: 'KEY_TV' };

export class SamsungLegacyDriver {
  constructor(room, save, log) { this.room = room; this.save = save; this.log = log; }

  get capabilities() {
    return { power: true, wake: true, keys: true, volume: true, apps: false, inputs: true, text: false,
      toast: false, preview: false, cxHome: false, nowPlaying: false, setVolume: false, pinPairing: true };
  }

  async status() {
    if (!this.room.host) return { online: false, power: 'unknown', error: 'No IP yet' };
    const online = (await tcpProbe(this.room.host, 8001)) || (await tcpProbe(this.room.host, 8080));
    if (!online) return { online: false, power: 'off' };
    const out = { online: true, power: 'on', paired: !!this.room.samsung?.token };
    try {
      const r = await httpRequest(`http://${this.room.host}:8001/api/v2/`, { timeout: 2500 });
      const d = r.json?.device || {};
      out.model = d.modelName; out.firmware = d.firmwareVersion;
      if (d.wifiMac && !this.room.mac) { this.room.mac = d.wifiMac; this.save(); }
    } catch {}
    return out;
  }

  async pairStart() { await helperCall({ op: 'pair_start', host: this.room.host }); return { pinShown: true }; }
  async pairPin(pin) {
    const r = await helperCall({ op: 'pair_pin', host: this.room.host, pin: String(pin) });
    this.room.samsung.token = r.token; this.room.samsung.sessionId = r.session_id; this.save();
    this.log(`${this.room.name}: paired`);
    return { paired: true };
  }
  async pair() { return this.pairStart(); }

  async key(name) {
    const s = this.room.samsung || {};
    if (!s.token) throw new Error('Pair this TV first: Settings tab → Pair (a PIN shows on the TV)');
    const k = KEYMAP[name] || (String(name).startsWith('KEY_') ? name : `KEY_${String(name).toUpperCase()}`);
    return helperCall({ op: 'key', host: this.room.host, token: s.token, session_id: s.sessionId, key: k }, 20000);
  }

  async powerOff() { return this.key('KEY_POWEROFF'); }
  async powerOn() {
    if (!this.room.mac) throw new Error('No MAC address yet. It fills in automatically once the TV is found while on.');
    await wakeOnLan(this.room.mac);
    return { sent: true, hint: '2015 Samsungs on Wi-Fi often ignore Wake-on-LAN. The IR remote or an HDMI-CEC device may be needed.' };
  }
  async inputs() {
    return [{ id: 'source', label: 'Source menu' }, { id: 'hdmi', label: 'HDMI (cycle)' },
      { id: 'KEY_HDMI1', label: 'HDMI 1' }, { id: 'KEY_HDMI2', label: 'HDMI 2' }, { id: 'KEY_HDMI3', label: 'HDMI 3' },
      { id: 'tv', label: 'Live TV' }];
  }
  async switchInput(id) { return this.key(id); }
  async apps() { return []; }
  async launch() { throw new Error('2015 Samsungs cannot launch apps over the network. Use the Home key and the remote.'); }
  async close() { throw new Error('Not supported on this TV'); }
  async text() { throw new Error('Not supported on this TV'); }
  async toast() { throw new Error('Not supported on this TV'); }
  async preview() { throw new Error('Not supported on this TV'); }
  async setVolume() { throw new Error('Only volume up/down is supported on this TV'); }
  async openUrl() { throw new Error('Not supported on this TV'); }
  close_() {}
}
