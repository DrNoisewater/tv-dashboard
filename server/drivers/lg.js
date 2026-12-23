// LG webOS driver: SSAP websocket (pairing prompt once on the TV), plus SSH
// (root) for screen capture fallback and CX Home editing.
import { connectWS } from '../ws.js';
import { httpRequest, sshRun, telnetRun, wakeOnLan, tcpProbe } from '../util.js';

const PERMISSIONS = [
  'LAUNCH', 'LAUNCH_WEBAPP', 'APP_TO_APP', 'CLOSE', 'TEST_OPEN', 'TEST_PROTECTED',
  'CONTROL_AUDIO', 'CONTROL_DISPLAY', 'CONTROL_INPUT_JOYSTICK', 'CONTROL_INPUT_MEDIA_RECORDING',
  'CONTROL_INPUT_MEDIA_PLAYBACK', 'CONTROL_INPUT_TV', 'CONTROL_POWER', 'CONTROL_TV_SCREEN',
  'CONTROL_TV_STANBY', 'CONTROL_TV_POWER', 'CONTROL_WOL', 'CONTROL_INPUT_TEXT', 'CONTROL_MOUSE_AND_KEYBOARD',
  'READ_APP_STATUS', 'READ_CURRENT_CHANNEL', 'READ_INPUT_DEVICE_LIST', 'READ_NETWORK_STATE',
  'READ_RUNNING_APPS', 'READ_TV_CHANNEL_LIST', 'READ_POWER_STATE', 'READ_COUNTRY_INFO', 'READ_SETTINGS',
  'READ_INSTALLED_APPS', 'READ_LGE_SDX', 'READ_NOTIFICATIONS', 'READ_TV_CURRENT_TIME', 'READ_TV_CONTENT_STATE',
  'READ_LGE_TV_INPUT_EVENTS', 'WRITE_NOTIFICATION_TOAST', 'WRITE_NOTIFICATION_ALERT', 'WRITE_SETTINGS', 'SEARCH'
];

// Generic key names used by the UI -> LG button names
const KEYMAP = { up: 'UP', down: 'DOWN', left: 'LEFT', right: 'RIGHT', ok: 'ENTER', back: 'BACK', home: 'HOME',
  menu: 'MENU', settings: 'QMENU', info: 'INFO', play: 'PLAY', pause: 'PAUSE', stop: 'STOP', rewind: 'REWIND',
  ffwd: 'FASTFORWARD', volup: 'VOLUMEUP', voldown: 'VOLUMEDOWN', mute: 'MUTE', chup: 'CHANNELUP', chdown: 'CHANNELDOWN',
  exit: 'EXIT', red: 'RED', green: 'GREEN', yellow: 'YELLOW', blue: 'BLUE' };

// Same call Homebrew Channel's "System reboot" uses, with a plain reboot if the TV is still up 20 s later.
// Homebrew's failsafe flag exists only while its startup scripts run; restarting in that window would
// trip Failsafe Mode, so wait (up to 30 s) for it to clear. Runs detached, so it outlives the connection.
// The quotes in TVDASH_"OK" keep telnet's echo of the command from looking like its output.
const REBOOT_CMD = `(trap '' HUP; PATH=$PATH:/sbin:/usr/sbin; sleep 1; n=0; ` +
  `while [ -e /var/luna/preferences/webosbrew_failsafe ] && [ $n -lt 30 ]; do sleep 1; n=$((n+1)); done; sync; ` +
  `luna-send -n 1 -f luna://com.webos.service.tvpower/power/reboot '{"reason":"cpuCommand"}' & sleep 20; reboot) ` +
  `</dev/null >/dev/null 2>&1 & echo TVDASH_"OK"`;

export class LGDriver {
  constructor(room, save, log) {
    this.room = room; this.save = save; this.log = log;
    this.ws = null; this.pointer = null; this.seq = 0; this.pending = new Map();
    this.connecting = null; this.pairing = false; this.lastMsgAt = 0;
    this.previewing = null; this.sshCaptureUntil = 0;
  }

  get capabilities() {
    return { power: true, wake: true, keys: true, volume: true, apps: true, inputs: true, text: true,
      toast: true, preview: true, reboot: true, cxHome: true, nowPlaying: true, setVolume: true };
  }

  async connect() {
    if (this.ws?.open) return this.ws;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const host = this.room.host;
      if (!host) throw new Error('No IP address saved for this TV');
      let ws;
      try { ws = await connectWS(`wss://${host}:3001/`); }
      catch { ws = await connectWS(`ws://${host}:3000/`); }
      ws.on('message', (m) => { this.lastMsgAt = Date.now(); this._onMessage(m); });
      ws.on('close', () => {
        if (this.ws && this.ws !== ws) return; // an older connection closing late
        this.ws = null; this.pointer?.close(); this.pointer = null;
        for (const p of this.pending.values()) p.reject(new Error('connection closed')); this.pending.clear();
      });
      ws.on('error', () => {});
      this.ws = ws;
      await this._register();
      return ws;
    })();
    try { return await this.connecting; } catch (e) { this.ws?.close(); this.ws = null; throw e; }
    finally { this.connecting = null; }
  }

  _onMessage(raw) {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    const p = this.pending.get(msg.id);
    if (!p) return;
    if (msg.type === 'registered') { this.pending.delete(msg.id); return p.resolve(msg.payload); }
    if (msg.type === 'response' && p.register) return; // "pairingType PROMPT" ack, wait for registered
    this.pending.delete(msg.id);
    if (msg.type === 'error') return p.reject(new Error(msg.error || 'TV returned an error'));
    if (msg.payload && msg.payload.returnValue === false) return p.reject(new Error(msg.payload.errorText || 'request failed'));
    p.resolve(msg.payload || {});
  }

  async _register() {
    const id = `register_${++this.seq}`;
    const payload = {
      forcePairing: false, pairingType: 'PROMPT',
      manifest: { manifestVersion: 1, appVersion: '1.1', permissions: PERMISSIONS }
    };
    if (this.room.lg?.clientKey) payload['client-key'] = this.room.lg.clientKey;
    this.pairing = !this.room.lg?.clientKey;
    const result = await new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id);
        reject(new Error(this.pairing ? 'Accept the connection prompt on the TV, then try again' : 'TV did not answer the pairing request')); },
        this.pairing ? 60000 : 8000);
      this.pending.set(id, { register: true, resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ type: 'register', id, payload }));
    });
    this.pairing = false;
    if (result?.['client-key'] && result['client-key'] !== this.room.lg.clientKey) {
      this.room.lg.clientKey = result['client-key'];
      this.save();
      this.log(`${this.room.name}: paired`);
    }
  }

  async request(uri, payload = {}, timeout = 8000) {
    await this.connect();
    const id = `r${++this.seq}`;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        // Nothing at all came back for this long: the connection is probably dead (TV switched
        // off at the wall), so drop it and reconnect on the next request instead of waiting on it.
        if (Date.now() - this.lastMsgAt >= timeout) this.ws?.terminate();
        reject(new Error(`TV did not answer ${uri}`));
      }, timeout);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ type: 'request', id, uri, payload }));
    });
  }

  async _pointer() {
    if (this.pointer?.open) return this.pointer;
    const r = await this.request('ssap://com.webos.service.networkinput/getPointerInputSocket');
    let url = r.socketPath;
    this.pointer = await connectWS(url);
    this.pointer.on('error', () => {});
    return this.pointer;
  }

  // ---------- public API ----------
  async status() {
    const online = await tcpProbe(this.room.host, 3001) || await tcpProbe(this.room.host, 3000);
    if (!online) return { online: false, power: 'off' };
    const out = { online: true, power: 'on', paired: !!this.room.lg?.clientKey };
    if (!out.paired && !this.ws) return out;
    try {
      const fg = await this.request('ssap://com.webos.applicationManager/getForegroundAppInfo', {}, 4000);
      out.appId = fg.appId || '';
      try {
        const ps = await this.request('ssap://com.webos.service.tvpower/power/getPowerState', {}, 3000);
        if (ps.state && ps.state !== 'Active') out.power = ps.state.toLowerCase().includes('screen') ? 'screen-off' : 'standby';
      } catch {}
      const v = await this.request('ssap://audio/getVolume', {}, 3000).catch(() => null);
      if (v) { out.volume = v.volumeStatus?.volume ?? v.volume; out.muted = v.volumeStatus?.muteStatus ?? v.muted; }
    } catch (e) { out.error = e.message; }
    return out;
  }

  async pair() { await this.connect(); return { paired: true }; }

  async key(name) {
    const btn = KEYMAP[name] || String(name).toUpperCase();
    if (btn === 'VOLUMEUP') return this.request('ssap://audio/volumeUp');
    if (btn === 'VOLUMEDOWN') return this.request('ssap://audio/volumeDown');
    if (btn === 'MUTE') {
      const v = await this.request('ssap://audio/getVolume').catch(() => ({}));
      const muted = v.volumeStatus?.muteStatus ?? v.muted ?? false;
      return this.request('ssap://audio/setMute', { mute: !muted });
    }
    const p = await this._pointer();
    p.send(`type:button\nname:${btn}\n\n`);
    return { ok: true };
  }

  async setVolume(v) { return this.request('ssap://audio/setVolume', { volume: Math.max(0, Math.min(100, Number(v))) }); }
  async powerOff() { return this.request('ssap://system/turnOff'); }
  async screenOff() { return this.request('ssap://com.webos.service.tvpower/power/turnOffScreen'); }
  async screenOn() { return this.request('ssap://com.webos.service.tvpower/power/turnOnScreen'); }
  async powerOn() {
    if (!this.room.mac) throw new Error('Save the TV\'s MAC address first (Settings tab). Also enable "Turn on via Wi-Fi/LAN" on the TV.');
    await wakeOnLan(this.room.mac);
    return { sent: true };
  }
  // Full restart (needs root). Falls back to telnet, since SSH is off in Homebrew's Failsafe Mode.
  async reboot() {
    let via = 'SSH';
    try {
      const out = await sshRun(this.room, REBOOT_CMD, { timeout: 12000 });
      if (!out.includes('TVDASH_OK')) throw new Error('the TV did not confirm');
    } catch (e) {
      const port = this.room.ssh?.telnetPort || 23;
      if (!await tcpProbe(this.room.host, port)) throw new Error(`Could not reboot over SSH: ${e.message}. Check Settings → SSH, or unplug the TV for a minute.`);
      await telnetRun(this.room.host, REBOOT_CMD, { port, expect: 'TVDASH_OK' });
      via = 'telnet';
    }
    this.close_();
    return { via };
  }

  async apps() {
    const r = await this.request('ssap://com.webos.applicationManager/listLaunchPoints');
    return (r.launchPoints || []).map((a) => ({
      id: a.id, title: a.title, icon: a.icon || a.largeIcon || '', bg: a.bgColor || '',
      system: !!a.systemApp, removable: !!a.removable
    }));
  }

  async launch(id, params) { return this.request('ssap://system.launcher/launch', params ? { id, params } : { id }); }
  async close(id) { return this.request('ssap://system.launcher/close', { id }); }

  async inputs() {
    const r = await this.request('ssap://tv/getExternalInputList');
    return (r.devices || []).map((d) => ({ id: d.id, label: d.label || d.id, connected: d.connected, icon: d.icon }));
  }
  async switchInput(id) { return this.request('ssap://tv/switchInput', { inputId: id }); }

  async text(str, enter) {
    await this.request('ssap://com.webos.service.ime/insertText', { text: String(str), replace: 0 });
    if (enter) await this.request('ssap://com.webos.service.ime/sendEnterKey');
    return { ok: true };
  }

  async toast(message) { return this.request('ssap://system.notifications/createToast', { message: String(message).slice(0, 200) }); }

  async openUrl(url) { return this.launch('com.webos.app.browser', { target: url }); }

  // Live preview. Protected (DRM) video usually captures black; that's the TV, not this app.
  // Calls that overlap share one capture, since both would write the same file on the TV.
  preview() {
    this.previewing ||= this._capture().finally(() => { this.previewing = null; });
    return this.previewing;
  }

  async _capture() {
    // The TV's own capture API first; if it is refused, use SSH for the next 10 minutes
    // rather than trying (and logging) it again on every live frame.
    if (Date.now() > this.sshCaptureUntil) {
      let why = 'no image returned';
      try {
        const r = await this.request('ssap://tv/executeOneShot', {}, 6000);
        if (r.imageUri) {
          const res = await httpRequest(r.imageUri, { raw: true, timeout: 6000 });
          if (res.status === 200 && res.body.length > 100) return { type: res.headers['content-type'] || 'image/jpeg', body: res.body };
        }
      } catch (e) { why = e.message; }
      this.sshCaptureUntil = Date.now() + 10 * 60_000;
      this.log(`${this.room.name}: TV capture unavailable (${why}), using SSH capture`);
    }
    const cmd = `rm -f /tmp/tvdash.jpg; luna-send -n 1 -f 'luna://com.webos.service.capture.client/executeOneShot' ` +
      `'{"path":"/tmp/tvdash.jpg","method":"DISPLAY","format":"JPEG","width":960,"height":540}' >/dev/null 2>&1; ` +
      `sleep 1; cat /tmp/tvdash.jpg`;
    const body = await sshRun(this.room, cmd, { binary: true, timeout: 15000 });
    if (!body.length) throw new Error('The TV returned an empty capture');
    return { type: 'image/jpeg', body };
  }

  close_() { this.pointer?.close(); this.ws?.close(); }
}
