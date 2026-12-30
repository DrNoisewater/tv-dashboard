// Samsung Tizen 2016+ driver (Bedroom Q60T): websocket remote on 8002 (token
// granted once via "Allow" prompt on the TV) and REST on 8001.
import { connectWS } from '../ws.js';
import { httpRequest, wakeOnLan, tcpProbe, sleep } from '../util.js';

const CLIENT_NAME = Buffer.from('TV Dashboard').toString('base64');

const KEYMAP = { up: 'KEY_UP', down: 'KEY_DOWN', left: 'KEY_LEFT', right: 'KEY_RIGHT', ok: 'KEY_ENTER',
  back: 'KEY_RETURN', home: 'KEY_HOME', menu: 'KEY_MENU', settings: 'KEY_MENU', info: 'KEY_INFO',
  play: 'KEY_PLAY', pause: 'KEY_PAUSE', stop: 'KEY_STOP', rewind: 'KEY_REWIND', ffwd: 'KEY_FF',
  volup: 'KEY_VOLUP', voldown: 'KEY_VOLDOWN', mute: 'KEY_MUTE', chup: 'KEY_CHUP', chdown: 'KEY_CHDOWN',
  exit: 'KEY_EXIT', source: 'KEY_SOURCE', power: 'KEY_POWER', red: 'KEY_RED', green: 'KEY_GREEN',
  yellow: 'KEY_YELLOW', blue: 'KEY_CYAN', hdmi: 'KEY_HDMI', tv: 'KEY_TV' };

// Well-known Tizen app IDs, used to show "now playing" (Samsung has no foreground-app API)
export const KNOWN_APPS = {
  '3201907018807': 'Netflix', '111299001912': 'YouTube', '3201901017640': 'Disney+',
  '3201606009684': 'Spotify', '3201601007625': 'Hulu', '3201512006785': 'Prime Video',
  'org.tizen.browser': 'Internet'
};

export class SamsungDriver {
  constructor(room, save, log) {
    this.room = room; this.save = save; this.log = log;
    this.ws = null; this.connecting = null; this.waiters = [];
  }

  get capabilities() {
    return { power: true, wake: true, keys: true, volume: true, apps: true, inputs: true, text: true,
      toast: false, preview: false, cxHome: false, nowPlaying: true, setVolume: false };
  }

  async connect() {
    if (this.ws?.open) return this.ws;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const host = this.room.host;
      if (!host) throw new Error('No IP address saved for this TV yet (use Find TVs or Settings)');
      const token = this.room.samsung?.token ? `&token=${this.room.samsung.token}` : '';
      const pairing = !token;
      const ws = await connectWS(`wss://${host}:8002/api/v2/channels/samsung.remote.control?name=${CLIENT_NAME}${token}`);
      ws.on('error', () => {});
      ws.on('close', () => { if (this.ws === ws) this.ws = null; });
      ws.on('message', (m) => this._onMessage(m));
      // Wait for the TV to accept (or refuse) this connection. Everything is tied to this one
      // socket, so a timed-out attempt leaves nothing behind that could swallow the next one.
      try {
        await new Promise((resolve, reject) => {
          const finish = (fn, v) => { clearTimeout(t); ws.off('message', onMsg); ws.off('close', onClose); fn(v); };
          const onMsg = (raw) => {
            let ev; try { ev = JSON.parse(raw).event; } catch { return; }
            if (ev === 'ms.channel.connect') finish(resolve);
            else if (ev === 'ms.channel.unauthorized') finish(reject, new Error('The TV denied access. On the TV: Settings → General → External Device Manager → Device Connection Manager → Device List, allow "TV Dashboard"'));
          };
          const onClose = () => finish(reject, new Error(pairing ? 'The TV closed the connection. Choose "Allow" when it asks, then try again' : 'The TV closed the connection'));
          const t = setTimeout(() => finish(reject, new Error(pairing ? 'Choose "Allow" on the TV, then try again' : 'TV did not accept the connection')), pairing ? 45000 : 8000);
          ws.on('message', onMsg);
          ws.on('close', onClose);
        });
      } catch (e) { ws.close(); throw e; }
      this.ws = ws;
      return ws;
    })();
    try { return await this.connecting; } finally { this.connecting = null; }
  }

  _onMessage(raw) {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (msg.event === 'ms.channel.connect' && msg.data?.token && msg.data.token !== this.room.samsung.token) {
      this.room.samsung.token = String(msg.data.token);
      this.save();
      this.log(`${this.room.name}: paired`);
    }
    const w = this.waiters.find((x) => x.event === msg.event);
    if (w) { this.waiters = this.waiters.filter((x) => x !== w); w.resolve(msg.data); }
  }

  async _send(obj) { const ws = await this.connect(); ws.send(JSON.stringify(obj)); }

  _await(event, ms = 6000) {
    return new Promise((resolve, reject) => {
      const entry = { event, resolve: (d) => { clearTimeout(t); resolve(d); } };
      const t = setTimeout(() => { this.waiters = this.waiters.filter((w) => w !== entry); reject(new Error('TV did not answer')); }, ms);
      this.waiters.push(entry);
    });
  }

  async info() {
    const r = await httpRequest(`http://${this.room.host}:8001/api/v2/`, { timeout: 2500 });
    return r.json || {};
  }

  async status() {
    if (!this.room.host) return { online: false, power: 'unknown', error: 'No IP yet' };
    const online = await tcpProbe(this.room.host, 8001);
    if (!online) return { online: false, power: 'off' };
    const out = { online: true, power: 'on', paired: !!this.room.samsung?.token };
    try {
      const info = await this.info();
      const d = info.device || {};
      if (d.PowerState) out.power = d.PowerState === 'on' ? 'on' : 'standby';
      out.model = d.modelName; out.firmware = d.firmwareVersion;
      if (d.wifiMac && !this.room.mac) { this.room.mac = d.wifiMac; this.save(); }
    } catch {}
    if (out.power === 'on') out.appId = await this._nowPlaying().catch(() => null);
    return out;
  }

  async _nowPlaying() {
    const ids = [...new Set([...(this.room.favorites || []), ...Object.keys(KNOWN_APPS)])].slice(0, 14);
    const res = await Promise.all(ids.map((id) =>
      httpRequest(`http://${this.room.host}:8001/api/v2/applications/${encodeURIComponent(id)}`, { timeout: 2000 })
        .then((r) => (r.json?.visible ? id : null)).catch(() => null)));
    return res.find(Boolean) || '';
  }

  async pair() { await this.connect(); return { paired: true }; }

  async key(name, cmd = 'Click') {
    const k = KEYMAP[name] || (String(name).startsWith('KEY_') ? name : `KEY_${String(name).toUpperCase()}`);
    await this._send({ method: 'ms.remote.control', params: { Cmd: cmd, DataOfCmd: k, Option: 'false', TypeOfRemote: 'SendRemoteKey' } });
    return { ok: true };
  }

  async powerOff() {
    const s = await this.info().catch(() => ({}));
    if (s.device?.PowerState === 'standby') return { already: true };
    // Q-series need a long press of KEY_POWER to fully power off
    await this.key('KEY_POWER', 'Press');
    await sleep(1500);
    await this.key('KEY_POWER', 'Release');
    return { ok: true };
  }

  async powerOn() {
    if (!this.room.mac) throw new Error('No MAC address yet. Connect once while the TV is on and it is filled in automatically.');
    await wakeOnLan(this.room.mac);
    return { sent: true, hint: 'If nothing happens: TV Settings → General → Network → Expert Settings → Power On with Mobile = On' };
  }

  async apps() {
    await this.connect();
    const answer = this._await('ed.installedApp.get', 8000); // listen before asking
    await this._send({ method: 'ms.channel.emit', params: { event: 'ed.installedApp.get', to: 'host' } });
    const d = await answer;
    const list = d?.data || [];
    return list.map((a) => ({ id: a.appId, title: a.name, icon: '', system: a.app_type === 4 }));
  }

  async launch(id, params) {
    const meta = typeof params === 'string' ? params : (params?.url || '');
    await this._send({ method: 'ms.channel.emit', params: { event: 'ed.apps.launch', to: 'host',
      data: { appId: id, action_type: id === 'org.tizen.browser' || meta ? 'NATIVE_LAUNCH' : 'DEEP_LINK', metaTag: meta } } });
    return { ok: true };
  }

  async close(id) {
    await httpRequest(`http://${this.room.host}:8001/api/v2/applications/${encodeURIComponent(id)}`, { method: 'DELETE' });
    return { ok: true };
  }

  async inputs() {
    return [{ id: 'source', label: 'Source menu' }, { id: 'hdmi', label: 'HDMI (cycle)' },
      { id: 'KEY_HDMI1', label: 'HDMI 1' }, { id: 'KEY_HDMI2', label: 'HDMI 2' }, { id: 'KEY_HDMI3', label: 'HDMI 3' },
      { id: 'KEY_HDMI4', label: 'HDMI 4' }, { id: 'tv', label: 'Live TV' }];
  }
  async switchInput(id) { return this.key(id); }

  async text(str, enter) {
    await this._send({ method: 'ms.remote.control', params: { Cmd: Buffer.from(String(str)).toString('base64'),
      DataOfCmd: 'base64', TypeOfRemote: 'SendInputString' } });
    if (enter) await this._send({ method: 'ms.remote.control', params: { TypeOfRemote: 'SendInputEnd' } });
    return { ok: true };
  }

  async openUrl(url) { return this.launch('org.tizen.browser', url); }
  async setVolume() { throw new Error('Samsung TVs only support volume up/down over the network'); }
  async toast() { throw new Error('Samsung TVs have no on-screen message API'); }
  async preview() { throw new Error('Samsung does not allow screen capture over the network'); }
  close_() { this.ws?.close(); }
}
