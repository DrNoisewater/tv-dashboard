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
const S = { rooms: [], gameNight: {}, log: [], view: '', tab: {}, apps: {}, inputs: {}, cx: null, preview: {} };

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
  const t = h('div', { class: 'toast' + (err ? ' err' : '') }, msg);
  document.body.append(t); clearTimeout(toastT); toastT = setTimeout(() => t.remove(), err ? 6000 : 2200);
}
const run = (fn, ok) => async (...a) => { try { const r = await fn(...a); if (ok) toast(typeof ok === 'function' ? ok(r) : ok); return r; } catch (e) { toast(e.message, true); } };
const room = (id) => S.rooms.find((r) => r.id === id);
const buzz = () => navigator.vibrate?.(8);

function sheet(title, ...content) {
  const bg = h('div', { class: 'sheet-bg', onclick: (e) => { if (e.target === bg) bg.remove(); } },
    h('div', { class: 'sheet' }, h('div', { class: 'row' }, h('h2', { class: 'grow' }, title), h('button', { class: 'ghost', onclick: () => bg.remove() }, 'Close')), ...content));
  document.body.append(bg);
  return bg;
}

// ---------- data ----------
async function load() {
  const s = await api('/api/state');
  S.rooms = s.rooms; S.gameNight = s.gameNight || {}; S.log = s.log || []; S.version = s.version || '';
  render();
}
function listen() {
  const es = new EventSource('/api/events');
  es.addEventListener('status', (e) => {
    const { id, status } = JSON.parse(e.data);
    const r = room(id); if (!r) return;
    const before = JSON.stringify(r.status);
    r.status = status;
    if (before !== JSON.stringify(status)) patchStatus(r);
  });
  es.addEventListener('log', (e) => { S.log.push(JSON.parse(e.data)); if (S.log.length > 200) S.log.shift(); });
  es.onerror = () => {};
}

const COLORS = ['#e50914', '#ff0033', '#113ccf', '#1db954', '#6d3cff', '#00a8e1', '#ff7a00', '#0f9d58', '#c2185b'];
function tileColor(s) { let x = 0; for (const c of String(s)) x = (x * 31 + c.charCodeAt(0)) >>> 0; return COLORS[x % COLORS.length]; }
function iconUrl(r, a) {
  if (!a.icon) return '';
  if (/^https?:/.test(a.icon)) return `/api/rooms/${r.id}/img?u=${encodeURIComponent(a.icon)}`;
  return '';
}
function stateText(r) {
  const s = r.status;
  if (!s) return ['', 'Checking…'];
  if (!r.host) return ['off', 'Not found yet'];
  if (!s.online) return ['off', 'Off or unreachable'];
  if (s.power === 'standby') return ['standby', 'Standby'];
  if (s.power === 'screen-off') return ['standby', 'Screen off'];
  return ['on', s.appName ? `Now: ${s.appName}` : 'On'];
}

// ---------- render ----------
const primaryRoom = () => S.rooms.find((r) => r.id === 'living') || S.rooms.find((r) => r.type === 'lg') || S.rooms[0];
function render() {
  const app = $('#app'); app.innerHTML = '';
  const home = primaryRoom();
  if (!home) { app.append(renderHome()); return; }
  const r = room(S.view) || home;
  app.append(renderRoom(r, r.id === home.id));
}
// Coming back to the app after a while counts as opening it again.
let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); return; }
  if (hiddenAt && Date.now() - hiddenAt > 60000 && !document.querySelector('.sheet-bg')) {
    S.tab = {};
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
    S.view = ''; render(); window.scrollTo(0, 0);
  }
});
window.addEventListener('hashchange', () => { S.view = location.hash.slice(1); render(); window.scrollTo(0, 0); });
const go = (id) => { location.hash = id || ''; };

function renderHome() {
  return h('div', {},
    h('header', { class: 'top' }, h('h1', {}, 'TVs'),
      h('button', { onclick: findTvs }, 'Find TVs'),
      h('button', { onclick: openSettings, 'aria-label': 'Settings' }, '⚙︎')),
    h('div', { class: 'wrap' },
      h('div', { class: 'allbar' },
        h('button', { class: 'danger', onclick: run(() => api('/api/all', { body: { action: 'off' } }), 'Turning all TVs off') }, '⏻  All off'),
        h('button', { onclick: () => askText('Message to every TV that supports it', (m) => api('/api/all', { body: { action: 'toast', message: m } }).then(summarize)) }, '💬  Message')),
      h('div', { class: 'rooms' }, S.rooms.map(roomCard)),
      h('p', { class: 'small muted', style: { marginTop: '22px' } }, 'Tip: add this page to your home screen for a full-screen app.')));
}
function summarize(res) {
  const bad = res.results.filter((x) => x.error);
  if (bad.length) toast(bad.map((b) => `${room(b.id)?.name}: ${b.error}`).join(' · '), true);
  return 'Done';
}

function roomCard(r) {
  const [cls, text] = stateText(r);
  const fav = (r.favorites || []).slice(0, 6);
  const el = h('div', { class: 'card room-card', 'data-room': r.id, onclick: (e) => { if (!e.target.closest('button')) go(r.id); } },
    h('div', { class: 'art' }),
    h('div', { class: 'row' },
      h('div', { class: 'grow' }, h('h2', {}, r.name), h('div', { class: 'model' }, `${r.model}${r.host ? ' · ' + r.host : ''}`)),
      h('button', { class: 'pwr' + (cls === 'on' ? ' on' : ''), 'data-pwr': '1', onclick: run(() => power(r)), 'aria-label': 'Power' }, '⏻')),
    h('div', { class: 'now' }, h('span', { class: 'dot ' + cls, 'data-dot': '1' }), h('span', { 'data-text': '1' }, text)),
    fav.length && r.capabilities.apps ? h('div', { class: 'quick' }, fav.map((id) =>
      h('button', { onclick: run(() => api(`/api/rooms/${r.id}/launch`, { body: { id } }), 'Opening…') }, S.apps[r.id]?.find((a) => a.id === id)?.title || r.favoriteNames?.[id] || shortId(id)))) : null);
  if (r.capabilities.preview && cls === 'on') loadThumb(r, el.querySelector('.art'));
  return el;
}
const shortId = (id) => String(id).split('.').pop();

async function loadThumb(r, el) {
  const last = S.preview[r.id];
  if (last && Date.now() - last.t < 60000) { el.style.backgroundImage = `url(${last.url})`; return; }
  try {
    const res = await fetch(`/api/rooms/${r.id}/preview`);
    if (!res.ok) return;
    const url = URL.createObjectURL(await res.blob());
    S.preview[r.id] = { url, t: Date.now() };
    el.style.backgroundImage = `url(${url})`;
  } catch {}
}

function patchStatus(r) {
  const main = room(S.view) || primaryRoom();
  if (main && r.id === main.id) {
    const [cls, text] = stateText(r);
    const d = $('[data-roomdot]'); if (d) d.className = 'dot ' + cls;
    const t = $('[data-roomtext]'); if (t) t.textContent = text;
    const p = $('[data-pwr]'); if (p) p.classList.toggle('on', cls === 'on');
  }
  const item = document.querySelector(`[data-other="${r.id}"]`);
  if (item) {
    const [cls, text] = stateText(r);
    item.querySelector('.dot').className = 'dot ' + cls;
    const t = item.querySelector('[data-othertext]'); if (t) t.textContent = text;
  }
}

async function power(r, action = 'toggle') {
  buzz();
  const res = await api(`/api/rooms/${r.id}/power`, { body: { action } });
  toast(res.hint ? `Wake signal sent. ${res.hint}` : res.sent ? 'Wake signal sent' : 'Done');
}

// ---------- room view ----------
const TABS = { remote: 'Remote', apps: 'Apps', custom: 'Customize', settings: 'Settings' };
function renderRoom(r, isHome) {
  const tab = S.tab[r.id] || 'remote';
  const [cls, text] = stateText(r);
  const body = h('div', {});
  const wrap = h('div', { class: 'wrap' },
    h('div', { class: 'roomgrid' },
      h('div', {}, renderTop(r), h('div', { class: 'row small', style: { marginTop: '10px' } },
        h('span', { class: 'dot ' + cls, 'data-roomdot': '1' }), h('span', { 'data-roomtext': '1' }, text),
        h('span', { class: 'grow' }), h('span', { class: 'muted' }, r.model)),
        quickBar(r, cls)),
      h('div', {},
        h('div', { class: 'tabs' }, Object.entries(TABS).map(([k, v]) =>
          h('button', { class: k === tab ? 'active' : '', onclick: () => { S.tab[r.id] = k; render(); } }, v))),
        body)));
  const view = h('div', {},
    h('header', { class: 'top' },
      isHome
        ? h('button', { class: 'ghost', onclick: openSettings, 'aria-label': 'Settings' }, '⚙︎')
        : h('button', { class: 'ghost', onclick: () => go('') }, '‹ ' + primaryRoom().name),
      h('h1', {}, r.name),
      fsButton()),
    wrap);
  const fill = { remote: tabRemote, apps: tabApps, custom: tabCustom, settings: tabSettings }[tab];
  fill(r, body);
  if (isHome) wrap.append(otherTvs(r));
  return view;
}

// Most-used controls, right under the preview: power, HDMI 1, volume.
const HDMI1 = { lg: 'HDMI_1', samsung: 'KEY_HDMI1', 'samsung-legacy': 'KEY_HDMI1' };
function quickBar(r, cls) {
  const hdmi = HDMI1[r.type];
  return h('div', { class: 'quickbar' },
    h('button', { class: 'pwr' + (cls === 'on' ? ' on' : ''), 'data-pwr': '1', onclick: run(() => { buzz(); return power(r); }), 'aria-label': 'Power' }, '⏻', h('span', {}, 'Power')),
    hdmi ? h('button', { class: 'hdmi', onclick: run(() => { buzz(); return api(`/api/rooms/${r.id}/input`, { body: { id: hdmi } }); }, 'Switched to HDMI 1') }, 'HDMI 1', h('span', {}, 'Input')) : null,
    keyBtn(r, 'voldown', '−'), keyBtn(r, 'mute', '🔇'), keyBtn(r, 'volup', '+'));
}

// Full screen: toggle in the header, and switch on with the first tap after opening.
const canFs = () => !!document.documentElement.requestFullscreen;
const enterFs = () => document.fullscreenElement || document.documentElement.requestFullscreen?.({ navigationUI: 'hide' }).catch(() => {});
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
      h('button', { class: 'ghost', onclick: findTvs }, 'Find TVs'),
      h('button', { class: 'danger', onclick: run(() => api('/api/all', { body: { action: 'off' } }), 'Turning all TVs off') }, '⏻ All off')),
    h('div', { class: 'otherlist' }, others.map((x) => {
      const [ocls, otext] = stateText(x);
      return h('button', { class: 'card otheritem', 'data-other': x.id, onclick: () => go(x.id) },
        h('div', { class: 'grow' }, h('b', {}, x.name), h('div', { class: 'small muted' }, x.model)),
        h('span', { class: 'now' }, h('span', { class: 'dot ' + ocls }), h('span', { class: 'small muted', 'data-othertext': '1' }, otext)));
    })));
}

let previewTimer = null;
function renderTop(r) {
  clearInterval(previewTimer);
  if (!r.capabilities.preview) {
    return h('div', { class: 'card nowcard' },
      h('div', { style: { fontSize: '34px' } }, '📺'),
      h('div', {}, h('b', {}, r.name), h('div', { class: 'small muted' },
        r.type === 'samsung-legacy' ? 'This 2015 Samsung allows remote keys only, with no screen capture.' : 'Samsung TVs do not allow screen capture over the network. The current app is shown when it is known.')));
  }
  const box = h('div', { class: 'preview' }, 'Live preview');
  let live = false;
  const shot = async () => {
    try {
      const res = await fetch(`/api/rooms/${r.id}/preview?t=${Date.now()}`);
      if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || 'no preview'); }
      const url = URL.createObjectURL(await res.blob());
      box.style.backgroundImage = `url(${url})`; box.firstChild.nodeType === 3 && (box.firstChild.textContent = '');
      S.preview[r.id] = { url, t: Date.now() };
    } catch (e) { box.firstChild.nodeType === 3 && (box.firstChild.textContent = e.message); }
  };
  const liveBtn = h('button', { onclick: () => {
    live = !live; liveBtn.textContent = live ? '■ Stop live' : '● Live';
    clearInterval(previewTimer); if (live) { shot(); previewTimer = setInterval(shot, 2500); }
  } }, '● Live');
  box.append(h('div', { class: 'bar' }, h('button', { onclick: shot }, '↻ Snapshot'), liveBtn));
  if (r.status?.online) shot();
  return h('div', {}, box, h('p', { class: 'small muted', style: { margin: '6px 2px 0', fontSize: '11px' } }, 'Netflix, Disney+ etc. show black in captures.'));
}

function keyBtn(r, key, label, cls) {
  return h('button', { class: cls, onclick: run(async () => { buzz(); await api(`/api/rooms/${r.id}/key`, { body: { key } }); }) }, label);
}

function tabRemote(r, el) {
  const c = r.capabilities;
  const dpad = h('div', { class: 'dpad' },
    keyBtn(r, 'up', '▲', 'u'), keyBtn(r, 'left', '◀', 'l'), keyBtn(r, 'ok', 'OK', 'ok'), keyBtn(r, 'right', '▶', 'r'), keyBtn(r, 'down', '▼', 'd'));
  // swipe on the d-pad = arrows
  let sx, sy;
  dpad.addEventListener('touchstart', (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  dpad.addEventListener('touchend', (e) => {
    const dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 40) return;
    const k = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : (dy > 0 ? 'down' : 'up');
    run(() => api(`/api/rooms/${r.id}/key`, { body: { key: k } }))(); buzz();
  });
  el.append(h('div', { class: 'remote' },
    h('div', { class: 'keys' }, keyBtn(r, 'back', '↩ Back'), keyBtn(r, 'home', '⌂ Home'), keyBtn(r, r.type === 'lg' ? 'settings' : 'menu', '☰ Menu')),
    dpad,
    h('div', { class: 'keys' }, keyBtn(r, 'chdown', 'Ch −'), keyBtn(r, 'info', 'Info'), keyBtn(r, 'chup', 'Ch +')),
    c.setVolume ? volumeSlider(r) : null,
    h('div', { class: 'keys' }, keyBtn(r, 'rewind', '⏪'), keyBtn(r, 'play', '▶'), keyBtn(r, 'pause', '⏸'),
      keyBtn(r, 'stop', '⏹'), keyBtn(r, 'ffwd', '⏩'), keyBtn(r, 'exit', 'Exit'))));

  const inputs = h('div', { class: 'chips' }, h('span', { class: 'small muted' }, 'Loading…'));
  el.append(h('div', { class: 'sec' }, h('h3', {}, 'Inputs'), inputs));
  api(`/api/rooms/${r.id}/inputs`).then(({ inputs: list }) => {
    inputs.innerHTML = '';
    for (const i of list) inputs.append(h('button', { onclick: run(() => api(`/api/rooms/${r.id}/input`, { body: { id: i.id } }), `Switched to ${i.label}`) }, i.label + (i.connected ? ' ●' : '')));
  }).catch((e) => { inputs.innerHTML = ''; inputs.append(h('span', { class: 'small muted' }, e.message)); });

  if (c.text) {
    const inp = h('input', { placeholder: 'Type into the focused search box on the TV' });
    el.append(h('div', { class: 'sec' }, h('h3', {}, 'Keyboard'), h('div', { class: 'row' }, inp,
      h('button', { class: 'primary', onclick: run(async () => { await api(`/api/rooms/${r.id}/text`, { body: { text: inp.value, enter: true } }); inp.value = ''; }, 'Sent') }, 'Send'))));
  }
  if (c.toast) {
    const inp = h('input', { placeholder: 'e.g. Dinner is ready!' });
    el.append(h('div', { class: 'sec' }, h('h3', {}, 'On-screen message'), h('div', { class: 'row' }, inp,
      h('button', { onclick: run(async () => { await api(`/api/rooms/${r.id}/toast`, { body: { message: inp.value } }); inp.value = ''; }, 'Shown on TV') }, 'Show'))));
  }
  if (r.type === 'lg') {
    el.append(h('div', { class: 'sec' }, h('h3', {}, 'Screen'), h('div', { class: 'chips' },
      h('button', { onclick: run(() => power(r, 'screenOff')) }, 'Screen off (audio keeps playing)'),
      h('button', { onclick: run(() => power(r, 'screenOn')) }, 'Screen on'))));
  }
}

function volumeSlider(r) {
  const v = r.status?.volume ?? 10;
  const lab = h('span', { class: 'small muted' }, `Volume ${v}`);
  const s = h('input', { type: 'range', min: 0, max: 60, value: v, style: { padding: 0 } });
  let t;
  s.addEventListener('input', () => { lab.textContent = `Volume ${s.value}`; clearTimeout(t);
    t = setTimeout(run(() => api(`/api/rooms/${r.id}/volume`, { body: { value: Number(s.value) } })), 150); });
  return h('div', { style: { width: '100%', maxWidth: '340px' } }, lab, s);
}

async function tabApps(r, el) {
  const c = r.capabilities;
  el.append(h('div', { class: 'row', style: { marginBottom: '12px' } },
    h('button', { class: 'primary', onclick: run(() => api(`/api/rooms/${r.id}/gamenight`, { body: {} }), 'Opening Game Night') }, '🎲 Game Night'),
    c.apps ? h('span', { class: 'small muted grow' }, 'Tap to open · ★ to pin to the card and the TV home page') : null));
  if (!c.apps) {
    el.append(h('div', { class: 'note warn' }, 'This 2015 Samsung does not share its app list or accept app launches over the network. Use the Remote tab (Home key) to move around, or see Customize for the root option.'));
    return;
  }
  const grid = h('div', { class: 'apps' }, h('span', { class: 'small muted' }, 'Loading apps…'));
  el.append(grid);
  try {
    const { apps } = await api(`/api/rooms/${r.id}/apps`);
    S.apps[r.id] = apps;
    grid.innerHTML = '';
    const fav = new Set(r.favorites || []);
    const sorted = [...apps].sort((a, b) => (fav.has(b.id) - fav.has(a.id)) || (a.system - b.system) || a.title.localeCompare(b.title));
    for (const a of sorted) {
      const icon = iconUrl(r, a);
      const star = h('span', { class: 'star' + (fav.has(a.id) ? ' on' : ''), onclick: run(async (e) => {
        e.stopPropagation();
        const f = new Set(r.favorites || []); f.has(a.id) ? f.delete(a.id) : f.add(a.id);
        const upd = await api(`/api/rooms/${r.id}`, { method: 'PATCH', body: { favorites: [...f] } });
        Object.assign(r, upd); star.classList.toggle('on', f.has(a.id));
      }) }, '★');
      grid.append(h('div', { class: 'app' + (r.status?.appId === a.id ? ' current' : ''),
        onclick: run(() => api(`/api/rooms/${r.id}/launch`, { body: { id: a.id } }), `Opening ${a.title}`) },
        star,
        h('div', { class: 'ic', style: icon ? { backgroundImage: `url(${icon})`, backgroundColor: a.bg || '#222' } : { background: tileColor(a.title) } }, icon ? '' : a.title.slice(0, 1)),
        h('div', { class: 't' }, a.title)));
    }
  } catch (e) { grid.innerHTML = ''; grid.append(h('div', { class: 'note warn' }, e.message)); }

  const url = h('input', { placeholder: 'https://…' });
  el.append(h('div', { class: 'sec' }, h('h3', {}, 'Open a web page on this TV'), h('div', { class: 'row' }, url,
    h('button', { onclick: run(() => api(`/api/rooms/${r.id}/url`, { body: { url: url.value } }), 'Opening') }, 'Open'))));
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
      h('div', { class: 'ph', style: { background: tileColor(id) } }),
      h('div', { class: 't' }, h('b', {}, S.apps[r.id]?.find((a) => a.id === id)?.title || r.favoriteNames?.[id] || shortId(id)), h('span', {}, id)),
      h('button', { disabled: i === 0, onclick: () => move(i, -1) }, '↑'),
      h('button', { disabled: i === fav.length - 1, onclick: () => move(i, 1) }, '↓'),
      h('button', { class: 'danger', onclick: () => { fav.splice(i, 1); persist(); } }, '✕'))));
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
    const saveEntries = run(async () => { const res = await api(`/api/rooms/${r.id}/cxhome/entries`, { method: 'PUT', body: { entries } }); draw(); return res; },
      (res) => `Saved (backup ${res.backup}). Reopen CX Home to see it.`);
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
      }, 'Restored. Reopen CX Home to see it.') }, 'Restore'))));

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
function tabRefresh(r) { if (S.view === r.id) render(); }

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
  const inp = h('input', { value });
  const bg = sheet(title, inp, h('button', { class: 'primary', style: { marginTop: '12px', width: '100%' }, onclick: run(async () => { await fn(inp.value); bg.remove(); }, 'Done') }, 'OK'));
  setTimeout(() => inp.focus(), 50);
}

async function findTvs() {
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
    h('h3', { style: { marginTop: '22px' } }, 'Activity'), logBox,
    h('p', { class: 'small muted', style: { marginTop: '12px' } }, `Version ${S.version || 'unknown'}`));
}

load().then(listen).catch((e) => { $('#app').append(h('div', { class: 'wrap' }, h('div', { class: 'note warn' }, `Could not load: ${e.message}`))); });
