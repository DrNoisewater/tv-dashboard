/* TV Dashboard UI: vanilla JS, no build step. */
const $ = (s, el = document) => el.querySelector(s);
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(c));
  return el;
};

// Every open starts on the Living Room LG's Remote tab, whatever page was last shown.
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
const S = { rooms: [], gameNight: {}, log: [], view: '', tab: {}, apps: {}, appsAsked: {}, preview: {}, hue: {}, version: '' };

async function api(path, opts = {}) {
  const r = await fetch(path, { method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'Content-Type': 'application/json' } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined });
  if (r.status === 401) { location.href = '/login.html'; throw new Error('login required'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}
let toastT;
function toast(msg, err) {
  document.querySelectorAll('.toast').forEach((t) => t.remove());
  const t = h('div', { class: 'toast' + (err ? ' err' : ''), role: 'status' }, msg);
  document.body.append(t); clearTimeout(toastT); toastT = setTimeout(() => t.remove(), err ? 6000 : 2200);
}
const run = (fn, ok) => async (...a) => { try { const r = await fn(...a); if (ok) toast(typeof ok === 'function' ? ok(r) : ok); return r; } catch (e) { toast(e.message, true); } };
const room = (id) => S.rooms.find((r) => r.id === id);
const buzz = () => navigator.vibrate?.(8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Enter on the phone keyboard does the same as the button beside the field.
function onEnter(input, btn) {
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); btn.click(); } });
}

function sheet(title, ...content) {
  const close = () => { bg.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const bg = h('div', { class: 'sheet-bg', onclick: (e) => { if (e.target === bg) close(); } },
    h('div', { class: 'sheet', role: 'dialog', 'aria-label': title }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, title), h('button', { class: 'ghost', onclick: close }, 'Close')), ...content));
  document.addEventListener('keydown', onKey);
  document.body.append(bg);
  bg.close = close;
  return bg;
}

// ---------- data ----------
async function load() {
  const s = await api('/api/state');
  S.rooms = s.rooms; S.gameNight = s.gameNight || {}; S.log = s.log || []; S.version = s.version || ''; S.hue = s.hue || {};
  render();
}
function listen() {
  const es = new EventSource('/api/events');
  // Sent on every (re)connect: catch up on status, and load a new version if one was just deployed.
  es.addEventListener('hello', (e) => {
    const { version, status, sleep: timers, hue } = JSON.parse(e.data);
    if (version && S.version && version !== S.version) return reloadWhenIdle();
    for (const [id, st] of Object.entries(status || {})) setStatus(id, st);
    for (const [id, at] of Object.entries(timers || {})) setSleep(id, at);
    if (hue) setHue(hue);
  });
  es.addEventListener('sleep', (e) => { const { id, sleepAt } = JSON.parse(e.data); setSleep(id, sleepAt); });
  es.addEventListener('hue', (e) => setHue(JSON.parse(e.data)));
  es.addEventListener('status', (e) => { const { id, status } = JSON.parse(e.data); setStatus(id, status); });
  es.addEventListener('log', (e) => { S.log.push(JSON.parse(e.data)); if (S.log.length > 200) S.log.shift(); });
  es.onerror = () => {};
}
function setStatus(id, status) {
  const r = room(id); if (!r) return;
  const before = JSON.stringify({ ...r.status, updated: 0 });
  r.status = status;
  if (before !== JSON.stringify({ ...status, updated: 0 })) patchStatus(r);
}
let reloadPending = false;
function reloadWhenIdle() {
  const busy = document.hidden || document.querySelector('.sheet-bg') || document.activeElement?.matches?.('input, textarea, select');
  if (busy) reloadPending = true; else location.reload();
}

const COLORS = ['#e50914', '#ff0033', '#113ccf', '#1db954', '#6d3cff', '#00a8e1', '#ff7a00', '#0f9d58', '#c2185b'];
function tileColor(s) { let x = 0; for (const c of String(s)) x = (x * 31 + c.charCodeAt(0)) >>> 0; return COLORS[x % COLORS.length]; }
function iconUrl(r, a) {
  if (!a.icon) return '';
  if (/^https?:/.test(a.icon)) return `/api/rooms/${r.id}/img?u=${encodeURIComponent(a.icon)}`;
  return '';
}
// app art: known brand, else the TV's own icon, else a generic glyph, else gradient + letter
function appArt(r, a, cls) {
  const title = a.title || shortId(a.id), b = TVBrands.find(title, a.id), icon = iconUrl(r, a);
  const el = h('div', { class: cls + ' art-tile' });
  const branded = () => {
    el.style.background = b.bg; el.innerHTML = b.svg;
    if (b.badge) el.append(h('span', { class: 'badge' }, b.badge));
  };
  const plain = () => {
    if (b) return branded();
    el.style.background = tileColor(title); el.textContent = title.slice(0, 1);
  };
  if (icon && (!b || b.generic)) {
    el.style.background = a.bg || '#222';
    el.append(h('img', { src: icon, alt: '', onerror: plain }));
  } else plain();
  return el;
}
function stateText(r) {
  const s = r.status;
  if (!s) return ['', 'Checking…'];
  if (!r.host) return ['off', 'Not found yet'];
  if (s.rebooting) return ['standby', 'Rebooting…'];
  if (!s.online) return ['off', 'Off or unreachable'];
  if (s.power === 'standby') return ['standby', 'Standby'];
  if (s.power === 'screen-off') return ['standby', 'Screen off'];
  return ['on', s.appName ? `Now: ${s.appName}` : 'On'];
}
const shortId = (id) => String(id).split('.').pop();
function appTitle(r, id) {
  const name = S.apps[r.id]?.find((a) => a.id === id)?.title || r.favoriteNames?.[id];
  return name && name !== id ? name : TVBrands.find('', id)?.name || shortId(id); // TV off since the last update: only the ID is known
}
const favApp = (r, id) => S.apps[r.id]?.find((a) => a.id === id) || { id, title: appTitle(r, id) };

// ---------- render ----------
const primaryRoom = () => S.rooms.find((r) => r.id === 'living') || S.rooms.find((r) => r.type === 'lg') || S.rooms[0];
const currentRoom = () => room(S.view) || primaryRoom();
function render() {
  const app = $('#app'); app.replaceChildren();
  const r = currentRoom();
  if (!r) { app.append(h('div', { class: 'wrap' }, h('div', { class: 'note warn' }, 'No TVs are set up yet.'))); return; }
  app.append(renderRoom(r, r.id === primaryRoom().id));
}
// Coming back to the app after a while counts as opening it again.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (reloadPending) { location.reload(); return; }
  if (hiddenAt && Date.now() - hiddenAt > 60000 && !document.querySelector('.sheet-bg')) {
    S.tab = {};
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    S.view = ''; render(); window.scrollTo(0, 0);
  }
});
window.addEventListener('hashchange', () => { S.view = location.hash.slice(1); render(); window.scrollTo(0, 0); });
const go = (id) => { location.hash = id || ''; };

// Live status arrives every few seconds: update just the bits that show it.
function patchStatus(r) {
  const [cls, text] = stateText(r);
  if (r.id === currentRoom()?.id) {
    const d = $('[data-roomdot]'); if (d) d.className = 'dot ' + cls;
    const t = $('[data-roomtext]'); if (t) t.textContent = text;
    const p = $('[data-pwr]'); if (p) p.classList.toggle('on', cls === 'on');
    const m = $('[data-mute]'); if (m) m.classList.toggle('on', !!r.status?.muted);
    if (volumeCtl?.roomId === r.id && r.status?.volume != null) volumeCtl.set(r.status.volume);
    if (cls === 'on' && previewCtl?.roomId === r.id) previewCtl.wake();
  }
  const item = document.querySelector(`[data-other="${r.id}"]`);
  if (item) {
    item.querySelector('.dot').className = 'dot ' + cls;
    const t = item.querySelector('[data-othertext]'); if (t) t.textContent = text;
  }
}

async function power(r, action = 'toggle') {
  buzz();
  const res = await api(`/api/rooms/${r.id}/power`, { body: { action } });
  toast(res.hint ? `Wake signal sent. ${res.hint}` : res.sent ? 'Wake signal sent' : 'Done');
}

function askReboot(r) {
  const yes = h('button', { class: 'danger', style: { marginTop: '14px', width: '100%', padding: '14px' }, onclick: run(async () => {
    yes.disabled = true; yes.textContent = 'Sending…';
    try { await api(`/api/rooms/${r.id}/reboot`, { body: {} }); } finally { bg.close(); }
  }, 'Rebooting. This takes a minute or two.') }, '↻ Reboot now');
  const bg = sheet(`Reboot ${r.name}?`, h('p', { class: 'muted', style: { margin: '8px 0 0' } },
    'This fully restarts the TV and closes whatever is playing.'), yes);
}

// ---------- room view ----------
const TABS = { remote: 'Remote', apps: 'Apps', custom: 'Customize', settings: 'Settings' };
const FILL = { remote: tabRemote, apps: tabApps, custom: tabCustom, settings: tabSettings };
function renderRoom(r, isHome) {
  const tab = S.tab[r.id] || 'remote';
  const [cls, text] = stateText(r);
  const wrap = h('div', { class: 'wrap' },
    h('div', { class: 'roomgrid' },
      h('div', {}, renderTop(r), h('div', { class: 'row small', style: { marginTop: '10px' } },
        h('span', { class: 'dot ' + cls, 'data-roomdot': '1' }), h('span', { 'data-roomtext': '1' }, text),
        h('span', { class: 'grow' }), h('span', { class: 'muted' }, r.model)),
        quickBar(r, cls)),
      h('div', {},
        h('div', { class: 'tabs' }, Object.entries(TABS).map(([k, v]) =>
          h('button', { class: k === tab ? 'active' : '', 'data-tab': k, onclick: () => showTab(r, k) }, v))),
        h('div', { id: 'tabbody' }))));
  const view = h('div', {},
    h('header', { class: 'top' },
      isHome
        ? h('button', { class: 'ghost', onclick: openSettings, 'aria-label': 'Settings' }, '⚙︎')
        : h('button', { class: 'ghost', onclick: () => go('') }, '‹ ' + primaryRoom().name),
      h('h1', {}, r.name),
      fsButton()),
    wrap);
  FILL[tab](r, $('#tabbody', view));
  if (isHome) wrap.append(otherTvs(r));
  return view;
}

// Switching tabs redraws only the tab itself, so the preview (and Live) keep running.
function showTab(r, k) {
  S.tab[r.id] = k;
  document.querySelectorAll('.tabs [data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === k));
  const old = $('#tabbody');
  if (!old) { render(); return; }
  // A fresh element: anything still loading for the old tab lands in the detached one.
  const body = h('div', { id: 'tabbody' });
  old.replaceWith(body);
  FILL[k](r, body);
  // If the tab bar is stuck at the top, start the new tab just below it.
  const tabs = $('.tabs'), gap = body.getBoundingClientRect().top - tabs.getBoundingClientRect().bottom;
  if (gap < 0) window.scrollBy(0, gap - 14);
}
function tabRefresh(r) { if (currentRoom()?.id === r.id) showTab(r, S.tab[r.id] || 'remote'); }

// Most-used controls, right under the preview: power, HDMI 1, volume.
const HDMI1 = { lg: 'HDMI_1', samsung: 'KEY_HDMI1', 'samsung-legacy': 'KEY_HDMI1' };
function quickBar(r, cls) {
  const hdmi = HDMI1[r.type];
  const mute = keyBtn(r, 'mute', keyIcon('mute'), r.status?.muted ? 'on' : '', 'Mute');
  mute.dataset.mute = '1';
  return h('div', { class: 'quickbar' },
    h('button', { class: 'pwr' + (cls === 'on' ? ' on' : ''), 'data-pwr': '1', onclick: run(() => power(r)), 'aria-label': 'Power', html: TVBrands.power }, h('span', {}, 'Power')),
    hdmi ? h('button', { class: 'hdmi', onclick: run(() => { buzz(); return api(`/api/rooms/${r.id}/input`, { body: { id: hdmi } }); }, 'Switched to HDMI 1') }, 'HDMI 1', h('span', {}, 'Input')) : null,
    keyBtn(r, 'voldown', '−', '', 'Volume down'), mute, keyBtn(r, 'volup', '+', '', 'Volume up'));
}

// Full screen: toggle in the header, and switch on with the first tap after opening.
const canFs = () => !!document.documentElement.requestFullscreen;
let fsBase = 0; // page height just before going full screen
const enterFs = () => {
  if (document.fullscreenElement) return;
  fsBase = innerHeight;
  document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
};
// Going full screen hides the browser's bars, so the page jumps up and the quick bar moves away
// from your thumb. Push the quick bar down by about the height that was freed (phones only; at
// most 90px, since part of it can come from bars at the bottom), so it stays where it was.
function fsShift() {
  const grew = document.fullscreenElement && fsBase && matchMedia('(pointer: coarse)').matches ? innerHeight - fsBase : 0;
  document.documentElement.style.setProperty('--fs-shift', `${Math.max(0, Math.min(90, grew))}px`);
}
addEventListener('resize', fsShift);
document.addEventListener('fullscreenchange', fsShift);
function fsButton() {
  if (!canFs()) return h('span', { style: { width: '44px' } });
  return h('button', { class: 'ghost fs', 'aria-label': 'Full screen', onclick: () => (document.fullscreenElement ? document.exitFullscreen() : enterFs()) }, '⛶');
}
if (canFs() && !matchMedia('(display-mode: fullscreen), (display-mode: standalone)').matches) {
  document.addEventListener('pointerup', enterFs, { once: true, capture: true });
}

function otherTvs(home) {
  const others = S.rooms.filter((x) => x.id !== home.id);
  if (!others.length) return null;
  return h('div', { class: 'sec othertvs' },
    h('div', { class: 'row' }, h('h3', { class: 'grow' }, 'Other TVs'),
      h('button', { class: 'ghost', onclick: findTvs }, 'Find TVs')),
    h('div', { class: 'row' },
      h('button', { class: 'grow', onclick: () => askText('Message to every TV', messageAll) }, '💬 Message'),
      h('button', { class: 'grow danger', onclick: run(() => api('/api/all', { body: { action: 'off' } }), 'Turning all TVs off'), html: TVBrands.power + ' All off' })),
    h('div', { class: 'otherlist' }, others.map((x) => {
      const [ocls, otext] = stateText(x);
      return h('button', { class: 'card otheritem', 'data-other': x.id, onclick: () => go(x.id) },
        h('div', { class: 'grow' }, h('b', {}, x.name), h('div', { class: 'small muted' }, x.model)),
        h('span', { class: 'now' }, h('span', { class: 'dot ' + ocls }), h('span', { class: 'small muted', 'data-othertext': '1' }, otext)));
    })));
}

// Only some TVs can show a message, so say where it appeared. An error keeps the text box open.
async function messageAll(text) {
  const message = text.trim();
  if (!message) throw new Error('Type a message first');
  const { results } = await api('/api/all', { body: { action: 'toast', message } });
  const name = (x) => room(x.id)?.name || x.id;
  const shown = results.filter((x) => x.ok).map(name).join(', ');
  const failed = results.filter((x) => x.error).map((x) => `${name(x)}: ${x.error}`);
  if (!shown) throw new Error(`Not shown. ${[...failed, ...results.filter((x) => x.skipped).map((x) => `${name(x)} ${x.skipped}`)].join(' · ')}`);
  toast([`Shown on ${shown}`, ...failed].join(' · '), failed.length > 0);
}

// ---------- live preview ----------
// One frame at a time per TV. Each new frame is decoded before it replaces the old one (no blank
// flash), and the old frame's memory is released, so Live can run for as long as you like.
let previewCtl = null;
const shotBusy = {};
async function takeShot(r) {
  if (shotBusy[r.id]) return;
  shotBusy[r.id] = true;
  try {
    const res = await fetch(`/api/rooms/${r.id}/preview?t=${Date.now()}`);
    if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || 'no preview'); }
    const url = URL.createObjectURL(await res.blob());
    const img = new Image(); img.src = url;
    await img.decode().catch(() => {});
    const old = S.preview[r.id]?.url;
    S.preview[r.id] = { url, t: Date.now() };
    if (previewCtl?.roomId === r.id) previewCtl.show(url);
    if (old) URL.revokeObjectURL(old);
  } catch (e) { if (previewCtl?.roomId === r.id) previewCtl.fail(e.message); }
  finally { shotBusy[r.id] = false; }
}

function renderTop(r) {
  previewCtl?.stop(); previewCtl = null;
  if (!r.capabilities.preview) {
    return h('div', { class: 'card nowcard' },
      h('div', { style: { fontSize: '34px' } }, '📺'),
      h('div', {}, h('b', {}, r.name), h('div', { class: 'small muted' },
        r.type === 'samsung-legacy' ? 'This 2015 Samsung allows remote keys only, with no screen capture.' : 'Samsung TVs do not allow screen capture over the network. The current app is shown when it is known.')));
  }
  const label = h('span', {}, 'Live preview');
  const box = h('div', { class: 'preview' }, label);
  let live = false, timer = null;
  const ctl = previewCtl = {
    roomId: r.id, hasImage: false,
    show(url) { box.style.backgroundImage = `url(${url})`; label.textContent = ''; ctl.hasImage = true; },
    fail(msg) { if (!ctl.hasImage) label.textContent = msg; else if (!live) toast(msg, true); },
    stop() { live = false; clearTimeout(timer); },
    wake() { if (!ctl.hasImage && !live) takeShot(r); }
  };
  // About one frame every 2.5 s; a slow capture is never overlapped, and nothing is captured while the app is hidden.
  const loop = async () => {
    const t0 = Date.now();
    if (!document.hidden) await takeShot(r);
    if (live) timer = setTimeout(loop, Math.max(300, 2500 - (Date.now() - t0)));
  };
  const liveBtn = h('button', { onclick: () => {
    live = !live; liveBtn.textContent = live ? '■ Stop live' : '● Live';
    clearTimeout(timer); if (live) loop();
  } }, '● Live');
  box.append(h('div', { class: 'bar' }, h('button', { onclick: () => takeShot(r) }, '↻ Snapshot'), liveBtn));
  // Show the last frame straight away; fetch a fresh one if it is old.
  const last = S.preview[r.id];
  if (last) ctl.show(last.url);
  if (r.status?.online && (!last || Date.now() - last.t > 20000)) takeShot(r);
  return h('div', {}, box, h('p', { class: 'small muted', style: { margin: '6px 2px 0', fontSize: '11px' } }, 'Netflix, Disney+ etc. show black in captures.'));
}

// ---------- remote ----------
// Keys that repeat while held down, like on a real remote.
const REPEATS = new Set(['up', 'down', 'left', 'right', 'volup', 'voldown', 'chup', 'chdown']);
// Drawn key symbols: as text they turn into mismatched emoji, or go missing, on some phones.
const KEY_ICONS = {
  rewind: '<path d="M12 5v14L2.5 12zM21.5 5v14L12 12z"/>', ffwd: '<path d="M12 5v14l9.5-7zM2.5 5v14L12 12z"/>',
  play: '<path d="M7 4.5v15L19.5 12z"/>', pause: '<path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/>', stop: '<path d="M6 6h12v12H6z"/>',
  mute: '<path d="M3 9.5v5h4l5 4.5V5L7 9.5z"/><path d="M16 9.5l5 5M21 9.5l-5 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>'
};
const keyIcon = (n) => h('i', { class: 'kic', html: `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">${KEY_ICONS[n]}</svg>` });
function keyBtn(r, key, label, cls, aria) {
  const send = () => api(`/api/rooms/${r.id}/key`, { body: { key } });
  const b = h('button', { class: cls || null, 'aria-label': aria, onclick: run(async () => {
    if (b.dataset.held) { delete b.dataset.held; return; } // the hold already sent its presses
    buzz(); await send();
  }) }, label);
  if (REPEATS.has(key)) holdToRepeat(b, send);
  return b;
}
// Hold for 0.4 s to repeat. Each press waits for the previous one, so nothing keeps
// arriving at the TV after you let go.
function holdToRepeat(btn, send) {
  let timer = null, holding = false, x0 = 0, y0 = 0;
  const stop = () => { clearTimeout(timer); holding = false; };
  btn.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    stop(); delete btn.dataset.held; x0 = e.clientX; y0 = e.clientY;
    timer = setTimeout(async () => {
      holding = true; btn.dataset.held = '1';
      while (holding) {
        buzz();
        try { await send(); } catch (err) { toast(err.message, true); break; }
        await sleep(110);
      }
    }, 400);
  });
  btn.addEventListener('pointermove', (e) => { if (Math.hypot(e.clientX - x0, e.clientY - y0) > 14) stop(); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) btn.addEventListener(ev, stop);
  btn.addEventListener('contextmenu', (e) => e.preventDefault());
}

function tabRemote(r, el) {
  const c = r.capabilities;
  const dpad = h('div', { class: 'dpad' },
    keyBtn(r, 'up', '▲', 'u', 'Up'), keyBtn(r, 'left', '◀', 'l', 'Left'), keyBtn(r, 'ok', 'OK', 'ok'), keyBtn(r, 'right', '▶', 'r', 'Right'), keyBtn(r, 'down', '▼', 'd', 'Down'));
  // swipe on the d-pad = arrows
  let sx, sy;
  dpad.addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  dpad.addEventListener('touchend', (e) => {
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 40) return;
    const k = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
    run(() => api(`/api/rooms/${r.id}/key`, { body: { key: k } }))(); buzz();
  });
  lightsCtl = null; shortcutCtl = null; sleepCtl?.stop(); sleepCtl = null;
  if (c.apps) el.append(shortcutRow(r));
  el.append(h('div', { class: 'remote' },
    h('div', { class: 'keys' }, keyBtn(r, 'back', '↩ Back'), keyBtn(r, 'home', '⌂ Home'), keyBtn(r, r.type === 'lg' ? 'settings' : 'menu', '☰ Menu')),
    dpad,
    h('div', { class: 'keys' }, keyBtn(r, 'chdown', 'Ch −', '', 'Channel down'), keyBtn(r, 'info', 'Info'), keyBtn(r, 'chup', 'Ch +', '', 'Channel up')),
    c.setVolume ? volumeSlider(r) : null,
    h('div', { class: 'keys' }, keyBtn(r, 'rewind', keyIcon('rewind'), '', 'Rewind'), keyBtn(r, 'play', keyIcon('play'), '', 'Play'), keyBtn(r, 'pause', keyIcon('pause'), '', 'Pause'),
      keyBtn(r, 'stop', keyIcon('stop'), '', 'Stop'), keyBtn(r, 'ffwd', keyIcon('ffwd'), '', 'Fast forward'), keyBtn(r, 'exit', 'Exit'))));

  if (hueHere(r)) el.append(lightsSection());
  el.append(sleepSection(r));

  const inputs = h('div', { class: 'chips' }, h('span', { class: 'small muted' }, 'Loading…'));
  el.append(h('div', { class: 'sec' }, h('h3', {}, 'Inputs'), inputs));
  api(`/api/rooms/${r.id}/inputs`).then(({ inputs: list }) => {
    inputs.replaceChildren(...list.map((i) => h('button', { onclick: run(() => api(`/api/rooms/${r.id}/input`, { body: { id: i.id } }), `Switched to ${i.label}`) }, i.label + (i.connected ? ' ●' : ''))));
  }).catch((e) => { inputs.replaceChildren(h('span', { class: 'small muted' }, e.message)); });

  if (c.text) {
    const inp = h('input', { placeholder: 'Type into the focused search box on the TV', enterkeyhint: 'send' });
    const btn = h('button', { class: 'primary', onclick: run(async () => { await api(`/api/rooms/${r.id}/text`, { body: { text: inp.value, enter: true } }); inp.value = ''; }, 'Sent') }, 'Send');
    onEnter(inp, btn);
    el.append(h('div', { class: 'sec' }, h('h3', {}, 'Keyboard'), h('div', { class: 'row' }, inp, btn)));
  }
  if (c.toast) {
    const inp = h('input', { placeholder: 'e.g. Dinner is ready!', enterkeyhint: 'send' });
    const btn = h('button', { onclick: run(async () => { await api(`/api/rooms/${r.id}/toast`, { body: { message: inp.value } }); inp.value = ''; }, 'Shown on TV') }, 'Show');
    onEnter(inp, btn);
    el.append(h('div', { class: 'sec' }, h('h3', {}, 'On-screen message'), h('div', { class: 'row' }, inp, btn)));
  }
  if (r.type === 'lg') {
    el.append(h('div', { class: 'sec' }, h('h3', {}, 'Screen and power'), h('div', { class: 'chips' },
      h('button', { onclick: run(() => power(r, 'screenOff')) }, 'Screen off (audio keeps playing)'),
      h('button', { onclick: run(() => power(r, 'screenOn')) }, 'Screen on'),
      c.reboot ? h('button', { class: 'danger', onclick: () => askReboot(r) }, '↻ Reboot TV') : null)));
  }
  if (r.type === 'lg' && r.id === S.hue.room && !S.hue.paired) {
    el.append(h('div', { class: 'sec' }, h('button', { class: 'linebtn', onclick: openHueSetup }, 'Set up Hue Sync Box')));
  }
}

// ---------- shortcuts to pinned apps ----------
const LIGHT_ICON = '<svg class="logo" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 17h6M10 20.500h4M12 3a6 6 0 0 0-3.500 10.900c.6.5.9 1.100.9 1.800h5.200c0-.7.3-1.300.9-1.800A6 6 0 0 0 12 3zM2.500 9H4M20 9h1.500M4 3.500l1.200 1M20 3.500l-1.200 1"/></svg>';
let shortcutCtl = null;
function shortcutRow(r) {
  const row = h('div', { class: 'shortcuts' });
  const tile = (name, art, attrs) => h('button', { class: 'shortcut', ...attrs }, art, h('span', { class: 't' }, name));
  const draw = () => {
    const fav = r.favorites || [];
    const tiles = fav.map((id) => {
      const a = favApp(r, id), name = String(a.title || a.id);
      return tile(name, appArt(r, a, 'ic'), { onclick: run(() => { buzz(); return api(`/api/rooms/${r.id}/launch`, { body: { id } }); }, `Opening ${name}`) });
    });
    if (hueHere(r)) {
      const on = S.hue.sync && S.hue.online !== false;
      tiles.unshift(tile('Light sync', h('div', { class: 'ic art-tile', html: LIGHT_ICON }), {
        class: 'shortcut light' + (on ? ' on' : ''), 'aria-pressed': String(!!on), onclick: run(toggleSync) }));
    }
    if (!fav.length) tiles.push(h('span', { class: 'small muted empty' }, 'Star apps in the Apps tab to pin them here.'));
    const x = row.scrollLeft;
    row.replaceChildren(...tiles);
    row.scrollLeft = x;
  };
  draw();
  shortcutCtl = { draw };
  // Names alone are not enough for an app with no logo of its own: get the TV's icons, once.
  if (!S.apps[r.id] && !S.appsAsked[r.id] && (r.favorites || []).some((id) => !TVBrands.find(appTitle(r, id), id))) {
    S.appsAsked[r.id] = true;
    api(`/api/rooms/${r.id}/apps`).then(({ apps }) => { S.apps[r.id] = apps; draw(); }).catch(() => {});
  }
  return row;
}

// ---------- sleep timer ----------
let sleepCtl = null;
function sleepSection(r) {
  const box = h('div', { class: 'chips', style: { alignItems: 'center' } });
  const sec = h('div', { class: 'sec' }, h('h3', {}, 'Sleep timer'), box);
  const set = (minutes) => run(async () => {
    buzz();
    const { sleepAt } = await api(`/api/rooms/${r.id}/sleep`, { body: { minutes } });
    setSleep(r.id, sleepAt);
  }, minutes ? `${r.name} will turn off in ${minutes} min` : 'Sleep timer cancelled');
  const draw = () => {
    box.replaceChildren(...[30, 60, 90].map((m) => h('button', { onclick: set(m) }, `${m} min`)));
    if (r.sleepAt) {
      const left = Math.ceil((r.sleepAt - Date.now()) / 60000);
      box.append(h('div', { class: 'sleepnow' },
        h('span', { class: 'grow' }, left > 0 ? `Turns off in ${left} min` : 'Turning off…'),
        h('button', { onclick: set(0) }, 'Cancel')));
    }
  };
  draw();
  const timer = setInterval(() => { if (!sec.isConnected) clearInterval(timer); else draw(); }, 15000);
  sleepCtl = { roomId: r.id, draw, stop: () => clearInterval(timer) };
  return sec;
}
function setSleep(id, at) {
  const r = room(id); if (!r || (r.sleepAt || 0) === at) return;
  r.sleepAt = at;
  if (sleepCtl?.roomId === id) sleepCtl.draw();
}

// ---------- Hue Sync Box ----------
const hueHere = (r) => !!S.hue.paired && S.hue.room === r.id;
let lightsCtl = null;
const hueSetups = new Set();
function setHue(state) {
  const was = S.hue.paired;
  S.hue = state;
  for (const s of hueSetups) if (s.el.isConnected) s.update(); else hueSetups.delete(s);
  if (!!was !== !!state.paired) {
    const r = currentRoom();
    if (r && (S.tab[r.id] || 'remote') === 'remote') tabRefresh(r);
    return;
  }
  lightsCtl?.update(); shortcutCtl?.draw();
}
async function hueSet(change) { setHue(await api('/api/hue/set', { body: change })); }
async function toggleSync() {
  buzz();
  const on = !(S.hue.sync && S.hue.online !== false);
  await hueSet({ syncActive: on });
  toast(on ? 'Light sync on' : 'Light sync off');
}

function lightsSection() {
  const tap = (change) => run(() => { buzz(); return hueSet(change); });
  const away = h('p', { class: 'small muted', style: { margin: '0 0 8px' } });
  const power = h('button', { class: 'synctoggle', onclick: run(toggleSync) });
  const modes = ['video', 'game', 'music'].map((m) => h('button', { onclick: tap({ mode: m }) }, m[0].toUpperCase() + m.slice(1)));
  const lab = h('label', {});
  const bright = h('input', { type: 'range', min: 0, max: 200, style: { padding: 0 }, 'aria-label': 'Brightness' });
  let lastSent = 0, t = null, touchedAt = 0;
  const push = () => { lastSent = Date.now(); run(() => hueSet({ brightness: Number(bright.value) }))(); };
  bright.addEventListener('input', () => {
    touchedAt = Date.now(); lab.textContent = `Brightness ${bright.value}%`; clearTimeout(t);
    const wait = 200 - (Date.now() - lastSent);
    if (wait <= 0) push(); else t = setTimeout(push, wait);
  });
  const levels = ['subtle', 'moderate', 'high', 'intense'].map((v) => h('button', { onclick: tap({ intensity: v }) }, v[0].toUpperCase() + v.slice(1)));
  const inputs = h('div', { class: 'chips' });
  const inputBox = h('div', {}, h('label', {}, 'Picture from'), inputs);
  const auto = h('button', { class: 'switchrow', role: 'switch', onclick: run(() => hueSet({ autoStart: !S.hue.autoStart })) },
    h('span', { class: 'grow' }, 'Start light sync by itself when the PlayStation comes on'), h('span', { class: 'knob' }));
  const now = h('span', { class: 'small muted' });
  const update = () => {
    const x = S.hue, on = x.sync && x.online !== false;
    now.textContent = x.online === false ? 'Not answering' : on ? `Sync on · ${x.mode[0].toUpperCase() + x.mode.slice(1)}` : 'Sync off';
    now.classList.toggle('on', on);
    away.textContent = x.online === false ? (x.error || 'The Sync Box is not answering.') : '';
    away.hidden = x.online !== false;
    power.textContent = `Light sync: ${on ? 'on' : 'off'}`;
    power.classList.toggle('on', on); power.setAttribute('aria-pressed', String(!!on));
    modes.forEach((b) => b.classList.toggle('active', b.textContent.toLowerCase() === x.mode));
    levels.forEach((b) => { b.classList.toggle('active', b.textContent.toLowerCase() === x.intensity); b.disabled = !on; });
    if (Date.now() - touchedAt > 2500) { bright.value = x.brightness ?? 100; lab.textContent = `Brightness ${bright.value}%`; }
    inputBox.hidden = !(x.inputs?.length > 1);
    inputs.replaceChildren(...(x.inputs || []).map((i) => h('button', { class: i.id === x.source ? 'active' : null, onclick: tap({ hdmiSource: i.id }) }, i.name)));
    auto.setAttribute('aria-checked', String(!!x.autoStart));
  };
  update();
  lightsCtl = { update };
  // Closed each time the app opens; stays as you left it while the app is open.
  return h('details', { class: 'sec drop', open: S.lightsOpen, ontoggle: (e) => { S.lightsOpen = e.target.open; } },
    h('summary', {}, h('h3', { class: 'grow' }, 'Lights'), now),
    h('div', { class: 'lights' }, away, power,
      h('div', { class: 'seg' }, modes), h('div', {}, lab, bright),
      h('div', {}, h('label', {}, 'Strength'), h('div', { class: 'chips' }, levels)), inputBox, auto));
}

// Pairing and forgetting; used in ⚙︎ Settings and in its own sheet.
function hueSetup() {
  const el = h('div', {});
  const progress = h('p', { class: 'small', role: 'status' });
  let shown = null, pairBtn = null, status = null;
  const build = () => {
    if (shown) {
      status = h('p', { class: 'small muted' });
      el.replaceChildren(h('p', { style: { margin: '4px 0' } }, h('b', {}, S.hue.name || 'Sync Box')),
        h('p', { class: 'small muted', style: { margin: 0 } }, `Address: ${S.hue.host}`), status,
        h('button', { class: 'danger', onclick: run(async () => {
          if (!confirm('Forget the Sync Box?')) return;
          setHue(await api('/api/hue/forget', { body: {} }));
        }, () => 'Done') }, 'Forget'));
      return;
    }
    const host = h('input', { placeholder: 'Sync Box address, e.g. 192.168.1.50', value: S.hue.host || '', 'aria-label': 'Sync Box address', enterkeyhint: 'go' });
    const list = h('div', { class: 'chips', style: { margin: '8px 0' } });
    const find = h('button', { onclick: run(async () => {
      find.disabled = true; find.textContent = 'Searching…';
      try {
        const { found } = await api('/api/hue/find', { body: {} });
        list.replaceChildren(...(found.length ? found.map((f) => h('button', { onclick: () => { host.value = f.host; } }, `${f.name} · ${f.host}`))
          : [h('span', { class: 'small muted' }, 'None found. Type its address below; the Hue Sync app shows it.')]));
        if (found.length === 1) host.value = found[0].host;
      } finally { find.disabled = false; find.textContent = 'Find'; }
    }) }, 'Find');
    pairBtn = h('button', { class: 'primary', onclick: run(async () => { setHue(await api('/api/hue/pair', { body: { host: host.value.trim() } })); }) }, 'Pair');
    onEnter(host, pairBtn);
    el.replaceChildren(find, list, h('div', { class: 'row' }, host, pairBtn),
      h('p', { class: 'small muted' }, 'Hold the button on the front of the Sync Box until its light turns green, then let go.'), progress);
  };
  const update = () => {
    if (shown !== !!S.hue.paired) { shown = !!S.hue.paired; build(); }
    if (shown) { status.textContent = S.hue.online === false ? 'Not answering right now.' : 'Paired and working.'; return; }
    const p = S.hue.pairing;
    pairBtn.disabled = p === 'waiting';
    progress.textContent = !p || p === 'done' ? '' : p === 'waiting' ? 'Waiting… hold the button on the Sync Box now.'
      : p === 'timeout' ? 'Time ran out. Tap Pair and try again.' : p;
  };
  update();
  hueSetups.add({ el, update });
  return el;
}
function openHueSetup() { sheet('Hue Sync Box', hueSetup()); }

// Sends while you drag (at most every 0.2 s, always the final value) and follows
// volume changes made with the TV's own remote.
let volumeCtl = null;
function volumeSlider(r) {
  const v = r.status?.volume ?? 10;
  const lab = h('span', { class: 'small muted' }, `Volume ${v}`);
  const s = h('input', { type: 'range', min: 0, max: 60, value: v, style: { padding: 0 }, 'aria-label': 'Volume' });
  let lastSent = 0, t = null, touchedAt = 0;
  const push = () => { lastSent = Date.now(); run(() => api(`/api/rooms/${r.id}/volume`, { body: { value: Number(s.value) } }))(); };
  s.addEventListener('input', () => {
    touchedAt = Date.now(); lab.textContent = `Volume ${s.value}`; clearTimeout(t);
    const wait = 200 - (Date.now() - lastSent);
    if (wait <= 0) push(); else t = setTimeout(push, wait);
  });
  volumeCtl = { roomId: r.id, set(nv) {
    if (!s.isConnected || Date.now() - touchedAt < 2500) return;
    s.value = nv; lab.textContent = `Volume ${nv}`;
  } };
  return h('div', { style: { width: '100%', maxWidth: '340px' } }, lab, s);
}

// The app list shows at once from the last visit, then updates from the TV.
async function tabApps(r, el) {
  if (!r.capabilities.apps) {
    el.append(h('div', { class: 'note warn' }, 'This 2015 Samsung does not share its app list or accept app launches over the network. Use the Remote tab (Home key) to move around, or see Customize for the root option.'));
    return;
  }
  el.append(h('div', { class: 'row', style: { marginBottom: '12px' } },
    h('button', { class: 'primary', onclick: run(() => api(`/api/rooms/${r.id}/gamenight`, { body: {} }), 'Opening Game Night') }, '🎲 Game Night'),
    h('span', { class: 'small muted grow' }, 'Tap to open · ★ pins to the Remote tab and the TV home page')));
  const grid = h('div', { class: 'apps' });
  const url = h('input', { placeholder: 'https://…', inputmode: 'url', enterkeyhint: 'go' });
  const open = h('button', { onclick: run(() => api(`/api/rooms/${r.id}/url`, { body: { url: url.value.trim() } }), 'Opening') }, 'Open');
  onEnter(url, open);
  el.append(grid, h('div', { class: 'sec' }, h('h3', {}, 'Open a web page on this TV'), h('div', { class: 'row' }, url, open)));

  const draw = (apps) => {
    const fav = new Set(r.favorites || []);
    const name = (a) => String(a.title || a.id);
    const sorted = [...apps].sort((a, b) => (fav.has(b.id) - fav.has(a.id)) || (a.system - b.system) || name(a).localeCompare(name(b)));
    grid.replaceChildren(...sorted.map((a) => {
      const star = h('span', { class: 'star' + (fav.has(a.id) ? ' on' : ''), role: 'button', 'aria-label': `Pin ${name(a)}`, onclick: run(async (e) => {
        e.stopPropagation();
        const f = new Set(r.favorites || []); f.has(a.id) ? f.delete(a.id) : f.add(a.id);
        const upd = await api(`/api/rooms/${r.id}`, { method: 'PATCH', body: { favorites: [...f] } });
        Object.assign(r, upd); star.classList.toggle('on', f.has(a.id));
      }) }, '★');
      return h('div', { class: 'app' + (r.status?.appId === a.id ? ' current' : ''),
        onclick: run(() => api(`/api/rooms/${r.id}/launch`, { body: { id: a.id } }), `Opening ${name(a)}`) },
        star,
        appArt(r, a, 'ic'),
        h('div', { class: 't' }, name(a)));
    }));
  };
  const cached = S.apps[r.id];
  if (cached) draw(cached); else grid.append(h('span', { class: 'small muted' }, 'Loading apps…'));
  try {
    const { apps } = await api(`/api/rooms/${r.id}/apps`);
    S.apps[r.id] = apps;
    if (!cached || JSON.stringify(apps) !== JSON.stringify(cached)) draw(apps);
  } catch (e) {
    if (cached) grid.before(h('div', { class: 'small muted', style: { marginBottom: '8px' } }, `TV not answering (${e.message}). Showing the apps from last time.`));
    else grid.replaceChildren(h('div', { class: 'note warn' }, e.message));
  }
}

// ---------- Customize ----------
function tabCustom(r, el) {
  if (r.type === 'lg') return customLG(r, el);
  return customSamsung(r, el);
}

function tvHomeSection(r) {
  const link = `${location.origin}/tv/${r.id}`;
  const fav = r.favorites || [];
  const list = h('div', { class: 'list' });
  const draw = () => {
    list.innerHTML = '';
    if (!fav.length) list.append(h('div', { class: 'small muted' }, 'No pinned apps yet. Star apps in the Apps tab; the TV home page then shows them in this order.'));
    fav.forEach((id, i) => list.append(h('div', { class: 'item' },
      appArt(r, favApp(r, id), 'ph'),
      h('div', { class: 't' }, h('b', {}, appTitle(r, id)), h('span', {}, id)),
      h('button', { disabled: i === 0, onclick: () => move(i, -1), 'aria-label': 'Move up' }, '↑'),
      h('button', { disabled: i === fav.length - 1, onclick: () => move(i, 1), 'aria-label': 'Move down' }, '↓'),
      h('button', { class: 'danger', onclick: () => { fav.splice(i, 1); persist(); }, 'aria-label': 'Unpin' }, '✕'))));
  };
  const persist = run(async () => { const u = await api(`/api/rooms/${r.id}`, { method: 'PATCH', body: { favorites: fav } }); Object.assign(r, u); draw(); });
  const move = (i, d) => { [fav[i], fav[i + d]] = [fav[i + d], fav[i]]; persist(); };
  draw();
  return h('div', { class: 'sec' }, h('h3', {}, 'TV home page (pinned apps, in order)'), list,
    h('div', { class: 'note', style: { marginTop: '10px' } },
      'This page is your own home screen for this TV: ', h('code', {}, link),
      '. The Samsung launcher app opens it; on any TV you can also open it in the browser.'));
}

function customSamsung(r, el) {
  const fw = r.status?.firmware || (r.type === 'samsung-legacy' ? '1580 (entered manually)' : '');
  if (r.type === 'samsung-legacy') {
    const num = fw ? Number((/(\d{4})/.exec(fw) || [])[1]) : null;
    el.append(h('div', { class: 'sec' }, h('h3', {}, 'Root (SamyGO)'),
      h('div', { class: 'note ' + (num && num > 1480 ? 'warn' : '') },
        fw ? `Firmware reported: ${fw}. ` : 'Firmware not reported over the network. Check on the TV: Menu → Support → Software Update. ',
        num ? (num <= 1480 ? 'That is 1480 or lower, so the SamyGO J-series root should apply.' : 'That is above 1480, so the public SamyGO J root does not apply to this firmware.') : '',
        h('ul', {},
          h('li', {}, 'Turn off automatic software updates on the TV now, so it does not move past a rootable version.'),
          h('li', {}, 'Root uses SamyGO\'s ROOT-J widget installed with Tizen Studio in Developer Mode (Apps → 12345), plus a USB drive with their SamyGO folder.'),
          h('li', {}, 'Once rooted, SSH (telnet/dropbear from SamyGO) can be added in Settings and this dashboard can be extended to it like the Living Room.')))));
  } else {
    el.append(h('div', { class: 'sec' }, h('h3', {}, 'Own apps on this TV'),
      h('div', { class: 'note' }, 'The Samsung Home button cannot be replaced on this model, but you can install your own apps and keep them first in the Samsung app row:',
        h('ol', {},
          h('li', {}, 'On the TV: Apps → type 1 2 3 4 5 → Developer mode On → Host PC IP = your Windows PC → restart the TV.'),
          h('li', {}, 'On Windows: install TizenBrew Device Manager, connect to this TV\'s IP.'),
          h('li', {}, 'Install the TV Dashboard launcher (.wgt from the tv-launcher-samsung folder), then TizenTube / Jellyfin / Moonlight as you like.'),
          h('li', {}, 'On the TV, long-press the launcher in the app row → Move, and put it first.')),
        fw ? h('div', { class: 'small', style: { marginTop: '6px' } }, `Firmware: ${fw}`) : null)));
  }
  if (r.capabilities.apps) el.append(tvHomeSection(r));
}

async function customLG(r, el) {
  el.append(h('div', { class: 'note' }, 'Edits CX Home on the TV over SSH. Every save makes a dated backup of apps.js first. Your tile order lives inside CX Home on the TV and is kept; newly added tiles appear at the end.'));
  const box = h('div', { class: 'sec' }, h('span', { class: 'small muted' }, 'Reading CX Home from the TV…'));
  el.append(box);
  let cx;
  try { cx = await api(`/api/rooms/${r.id}/cxhome`); }
  catch (e) {
    box.innerHTML = '';
    box.append(h('div', { class: 'note warn' }, `Could not reach the TV over SSH: ${e.message}`,
      h('div', { class: 'small', style: { marginTop: '6px' } }, 'Check Settings → SSH. The container needs your SSH key at the key path, or a password.')));
    return;
  }
  box.innerHTML = '';
  const reload = h('button', { class: 'primary', onclick: run(() => api(`/api/rooms/${r.id}/cxhome/reload`, { body: {} }), 'CX Home reopened') }, 'Reopen CX Home on TV');
  box.append(h('div', { class: 'row' }, h('h3', { class: 'grow', style: { margin: 0 } }, `Tiles (${cx.entries.length})`), reload));

  if (!cx.parsed) {
    box.append(h('div', { class: 'note warn', style: { marginTop: '10px' } }, cx.error, '. The raw editor below still works.'));
  } else {
    const k = cx.keys; const entries = cx.entries;
    const list = h('div', { class: 'list', style: { marginTop: '10px' } });
    const draw = () => {
      list.innerHTML = '';
      entries.forEach((e, i) => {
        const iconName = String(e[k.icon] || '').split('/').pop();
        const img = cx.icons.includes(iconName) ? h('img', { src: `/api/rooms/${r.id}/cxhome/icon/${encodeURIComponent(iconName)}`, loading: 'lazy' }) : h('div', { class: 'ph', style: { background: tileColor(e[k.id]) } });
        list.append(h('div', { class: 'item' }, img,
          h('div', { class: 't' }, h('b', {}, e[k.title] || e[k.id]), h('span', {}, e[k.id])),
          h('button', { onclick: () => askText('Tile name', async (v) => { e[k.title] = v; await saveEntries(); }, e[k.title]) }, 'Rename'),
          h('button', { class: 'danger', onclick: () => { if (confirm(`Remove "${e[k.title] || e[k.id]}" from CX Home? A backup is kept.`)) { entries.splice(i, 1); saveEntries(); } } }, '✕')));
      });
    };
    const saveEntries = run(async () => {
      try { const res = await api(`/api/rooms/${r.id}/cxhome/entries`, { method: 'PUT', body: { entries } }); draw(); return res; }
      catch (e) { tabRefresh(r); throw e; } // show what the TV really has
    }, (res) => `Saved (backup ${res.backup}). Reopen CX Home to see it.`);
    draw();
    box.append(list);

    // add from installed apps
    const sel = h('select', {}, h('option', { value: '' }, 'Loading installed apps…'));
    const add = h('button', { class: 'primary', onclick: run(async () => {
      if (!sel.value) return;
      const res = await api(`/api/rooms/${r.id}/cxhome/add`, { body: { appId: sel.value } });
      tabRefresh(r);
      return res;
    }, (res) => `Added ${res.entry[cx.keys.title] || res.entry[cx.keys.id]}${res.iconCopied ? '' : ' (no icon found)'}`) }, 'Add tile');
    box.append(h('div', { class: 'sec' }, h('h3', {}, 'Add an installed app'), h('div', { class: 'row' }, h('div', { class: 'grow' }, sel), add)));
    api(`/api/rooms/${r.id}/apps`).then(({ apps }) => {
      const have = new Set(entries.map((e) => e[k.id]));
      sel.innerHTML = '';
      const avail = apps.filter((a) => !have.has(a.id) && a.id !== r.cxHome?.appId).sort((a, b) => a.title.localeCompare(b.title));
      sel.append(h('option', { value: '' }, avail.length ? `Choose (${avail.length} available)` : 'Every installed app already has a tile'));
      for (const a of avail) sel.append(h('option', { value: a.id }, `${a.title}  ·  ${a.id}`));
    }).catch((e) => { sel.innerHTML = ''; sel.append(h('option', {}, e.message)); });
  }

  // backups
  const bsel = h('select', {}, cx.backups.length ? cx.backups.map((b) => h('option', { value: b }, b)) : h('option', { value: '' }, 'No backups yet'));
  box.append(h('div', { class: 'sec' }, h('h3', {}, 'Backups on the TV'),
    h('div', { class: 'row' }, h('div', { class: 'grow' }, bsel),
      h('button', { disabled: !cx.backups.length, onclick: run(async () => {
        if (!confirm(`Restore apps.js from ${bsel.value}?`)) return;
        await api(`/api/rooms/${r.id}/cxhome/restore`, { body: { name: bsel.value } }); tabRefresh(r);
      }, 'Restored (the tiles before it were backed up). Reopen CX Home to see it.') }, 'Restore'))));

  // raw editor
  const ta = h('textarea', { spellcheck: 'false' }); ta.value = cx.raw;
  const det = h('details', { class: 'sec' }, h('summary', { class: 'small' }, 'Advanced: edit apps.js directly'), ta,
    h('div', { class: 'row', style: { marginTop: '8px' } },
      h('button', { class: 'primary', onclick: run(async () => { await api(`/api/rooms/${r.id}/cxhome/raw`, { method: 'PUT', body: { text: ta.value } }); tabRefresh(r); }, 'Saved with backup') }, 'Save apps.js'),
      h('span', { class: 'small muted' }, 'It is checked before saving.')),
    cx.configJs ? h('details', { style: { marginTop: '10px' } }, h('summary', { class: 'small muted' }, 'config.js (read only)'), h('pre', { class: 'log' }, cx.configJs)) : null);
  box.append(det);
  el.append(tvHomeSection(r));
}

// ---------- Settings ----------
function tabSettings(r, el) {
  const f = (label, input) => h('div', {}, h('label', {}, label), input);
  const host = h('input', { value: r.host || '', placeholder: '192.168.1.x', inputmode: 'decimal' });
  const mac = h('input', { value: r.mac || '', placeholder: 'aa:bb:cc:dd:ee:ff (for power on)' });
  const name = h('input', { value: r.name });
  const model = h('input', { value: r.model || '' });
  const type = h('select', {}, [['lg', 'LG webOS'], ['samsung', 'Samsung 2016+ (Tizen 3+)'], ['samsung-legacy', 'Samsung 2014/2015 (PIN pairing)']]
    .map(([v, t]) => h('option', { value: v, selected: v === r.type }, t)));
  el.append(h('div', { class: 'card' }, f('Name', name), f('IP address', host), f('MAC address', mac), f('Model', model), f('TV type', type),
    h('button', { class: 'primary', style: { marginTop: '14px' }, onclick: run(async () => {
      const u = await api(`/api/rooms/${r.id}`, { method: 'PATCH', body: { name: name.value, host: host.value.trim(), mac: mac.value.trim(), model: model.value.trim(), type: type.value } });
      Object.assign(r, u); render();
    }, 'Saved') }, 'Save'),
    h('p', { class: 'small muted' }, 'Leave the IP blank to have the dashboard find this TV by model. Setting a DHCP reservation on the router keeps it stable.')));

  // pairing
  const pairBox = h('div', { class: 'card sec' }, h('h3', {}, 'Pairing'),
    h('p', { class: 'small muted', style: { marginTop: 0 } }, r.paired ? 'Paired.' : 'Not paired yet.'),
    r.type === 'samsung-legacy' ? legacyPair(r) : h('div', { class: 'row' },
      h('button', { class: 'primary', onclick: run(async () => {
        toast(r.type === 'lg' ? 'Accept the prompt on the TV…' : 'Choose "Allow" on the TV…');
        await api(`/api/rooms/${r.id}/pair`, { body: {} }); await load();
      }, 'Paired') }, r.paired ? 'Reconnect' : 'Pair now')),
    r.paired ? h('button', { class: 'ghost', style: { marginTop: '8px' }, onclick: run(async () => {
      if (!confirm('Forget the pairing with this TV?')) return;
      Object.assign(r, await api(`/api/rooms/${r.id}`, { method: 'PATCH', body: { resetPairing: true } })); render();
    }) }, 'Forget pairing') : null);
  el.append(pairBox);

  if (r.ssh) {
    const user = h('input', { value: r.ssh.user || 'root' });
    const port = h('input', { value: r.ssh.port || 22, inputmode: 'numeric' });
    const key = h('input', { value: r.ssh.keyFile || '' });
    const pw = h('input', { type: 'password', placeholder: r.ssh.hasPassword ? '(saved, leave blank to keep)' : 'optional, e.g. Homebrew default' });
    el.append(h('div', { class: 'card sec' }, h('h3', {}, 'SSH (root)'),
      f('User', user), f('Port', port), f('Private key path inside the container', key), f('Password (instead of a key)', pw),
      h('button', { class: 'primary', style: { marginTop: '14px' }, onclick: run(async () => {
        const ssh = { user: user.value, port: Number(port.value), keyFile: key.value };
        if (pw.value) ssh.password = pw.value;
        Object.assign(r, await api(`/api/rooms/${r.id}`, { method: 'PATCH', body: { ssh } }));
      }, 'Saved') }, 'Save SSH')));
  }
  el.append(h('div', { class: 'card sec' }, h('h3', {}, 'About this TV'), h('p', { class: 'small muted', style: { margin: 0 } }, r.notes || ''),
    r.status?.firmware ? h('p', { class: 'small' }, `Firmware: ${r.status.firmware}`) : null,
    h('p', { class: 'small' }, 'Capabilities: ', Object.entries(r.capabilities).filter(([, v]) => v).map(([k]) => k).join(', '))));
}

function legacyPair(r) {
  const pin = h('input', { placeholder: 'PIN shown on the TV', inputmode: 'numeric', style: { maxWidth: '180px' } });
  return h('div', {},
    h('button', { class: 'primary', onclick: run(() => api(`/api/rooms/${r.id}/pair`, { body: {} }), 'A PIN should now be on the TV') }, '1. Show PIN on TV'),
    h('div', { class: 'row', style: { marginTop: '10px' } }, pin,
      h('button', { onclick: run(async () => { await api(`/api/rooms/${r.id}/pair/pin`, { body: { pin: pin.value } }); await load(); }, 'Paired') }, '2. Submit PIN')));
}

// ---------- global ----------
function askText(title, fn, value = '') {
  const inp = h('input', { value, enterkeyhint: 'done' });
  const ok = h('button', { class: 'primary', style: { marginTop: '12px', width: '100%' }, onclick: run(async () => { await fn(inp.value); bg.close(); }) }, 'OK');
  onEnter(inp, ok);
  const bg = sheet(title, inp, ok);
  setTimeout(() => inp.focus(), 50);
}

let searching = false;
async function findTvs() {
  if (searching) { toast('Still searching…'); return; }
  searching = true;
  toast('Searching the network (about 10 s)…');
  try {
    const r = await api('/api/discover', { body: {} });
    S.rooms = r.rooms; render();
    sheet('TVs found', r.found.length ? h('div', { class: 'list' }, r.found.map((d) => h('div', { class: 'item' },
      h('div', { class: 't' }, h('b', {}, `${d.name || d.model || d.brand} (${d.ip})`), h('span', {}, `${d.brand} · ${d.model || 'model unknown'}${d.mac ? ' · ' + d.mac : ''}`)),
      h('span', { class: 'small ' + (d.room ? '' : 'muted') }, d.room ? `→ ${room(d.room)?.name}` : 'not matched'))))
      : h('p', { class: 'muted' }, 'No TVs answered. Make sure they are on and that the dashboard container uses host networking.'),
      h('p', { class: 'small muted' }, 'TVs are matched to rooms by model. Unmatched ones can be set by IP in a room\'s Settings tab.'));
  } catch (e) { toast(e.message, true); }
  finally { searching = false; }
}

function openSettings() {
  const url = h('input', { value: S.gameNight.url || '', placeholder: 'http://192.168.1.241:PORT' });
  const lg = h('input', { value: S.gameNight.lgAppId || '' });
  const sam = h('input', { value: S.gameNight.samsungAppId || '', placeholder: 'optional: Tizen app ID if you sideload Game Night' });
  const logBox = h('div', { class: 'log' }, S.log.slice(-80).join('\n') || 'Nothing yet.');
  sheet('Settings',
    h('h3', {}, 'Game Night'),
    h('label', {}, 'Game Night web address (used by Samsung TVs)'), url,
    h('label', {}, 'LG app ID'), lg,
    h('label', {}, 'Samsung app ID'), sam,
    h('button', { class: 'primary', style: { marginTop: '12px' }, onclick: run(async () => { S.gameNight = (await api('/api/settings', { method: 'PATCH', body: { gameNight: { url: url.value.trim(), lgAppId: lg.value.trim(), samsungAppId: sam.value.trim() } } })).gameNight; }, 'Saved') }, 'Save'),
    h('h3', { style: { marginTop: '22px' } }, 'Hue Sync Box'), hueSetup(),
    h('h3', { style: { marginTop: '22px' } }, 'Activity'), logBox,
    h('p', { class: 'small muted', style: { marginTop: '12px' } }, `Version ${S.version || 'unknown'}`));
}

load().then(listen).catch((e) => { $('#app').append(h('div', { class: 'wrap' }, h('div', { class: 'note warn' }, `Could not load: ${e.message}`))); });
