// CX Home tile editor over SSH (rooted LG CX). Edits the installed catalog
// (apps.js -> window.TV_APPS) with a timestamped backup before every write.
// The tile ORDER you arranged lives in CX Home's browser storage on the TV and
// is not touched; new tiles are appended at the end by CX Home itself.
import vm from 'node:vm';
import { sshRun, shq } from './util.js';

function findArraySpan(src) {
  const m = /TV_APPS\s*=\s*/.exec(src);
  if (!m) return null;
  let i = src.indexOf('[', m.index + m[0].length);
  if (i < 0) return null;
  const start = i;
  let depth = 0, str = null;
  for (; i < src.length; i++) {
    const c = src[i], n = src[i + 1];
    if (str) {
      if (c === '\\') { i++; continue; }
      if (c === str) str = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { str = c; continue; }
    if (c === '/' && n === '/') { i = src.indexOf('\n', i); if (i < 0) return null; continue; }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2) + 1; if (i <= 0) return null; continue; }
    if (c === '[' || c === '{') depth++;
    if (c === ']' || c === '}') { depth--; if (depth === 0) return { start, end: i + 1 }; }
  }
  return null;
}

export function parseCatalog(src) {
  const span = findArraySpan(src);
  if (!span) return { parsed: false, error: 'Could not find window.TV_APPS in apps.js' };
  try {
    const entries = vm.runInNewContext(`(${src.slice(span.start, span.end)})`, {}, { timeout: 500 });
    if (!Array.isArray(entries)) throw new Error('TV_APPS is not a list');
    const sample = entries.find((e) => e && typeof e === 'object') || {};
    const pick = (...ks) => ks.find((k) => k in sample) || ks[0];
    const keys = { id: pick('id', 'appId', 'app_id'), title: pick('title', 'name', 'label'), icon: pick('icon', 'iconPath', 'img', 'image') };
    return { parsed: true, entries, keys, span };
  } catch (e) { return { parsed: false, error: `apps.js could not be read as data: ${e.message}` }; }
}

export function serializeCatalog(src, span, entries) {
  return src.slice(0, span.start) + JSON.stringify(entries, null, 2) + src.slice(span.end);
}

export class CxHome {
  constructor(room, lgDriver) { this.room = room; this.lg = lgDriver; }
  get dir() { return this.room.cxHome?.dir; }

  async read() {
    const dir = shq(this.dir);
    const out = await sshRun(this.room,
      `cd ${dir} && cat apps.js && printf '\\n@@CFG@@\\n' && cat config.js 2>/dev/null; printf '\\n@@BAK@@\\n'; ls -1t apps.js.* 2>/dev/null | head -20; printf '@@ICONS@@\\n'; ls -1 icons 2>/dev/null`);
    const [appsJs, rest1 = ''] = out.split('\n@@CFG@@\n');
    const [configJs, rest2 = ''] = rest1.split('\n@@BAK@@\n');
    const [bak, icons = ''] = rest2.split('@@ICONS@@\n');
    const cat = parseCatalog(appsJs);
    return {
      raw: appsJs, configJs, parsed: cat.parsed, error: cat.error,
      entries: cat.entries || [], keys: cat.keys || null,
      backups: bak.split('\n').map((s) => s.trim()).filter(Boolean),
      icons: icons.split('\n').map((s) => s.trim()).filter(Boolean)
    };
  }

  _backupName() {
    return `apps.js.before-dashboard-${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '')}`;
  }

  async _write(text) {
    const backup = this._backupName();
    await sshRun(this.room, `cd ${shq(this.dir)} && cp apps.js ${shq(backup)} && cat > apps.js.new && mv apps.js.new apps.js`, { input: text });
    return { backup };
  }

  async saveEntries(entries) {
    const cur = await sshRun(this.room, `cat ${shq(this.dir + '/apps.js')}`);
    const cat = parseCatalog(cur);
    if (!cat.parsed) throw new Error(cat.error);
    if (!Array.isArray(entries)) throw new Error('entries must be a list');
    const r = await this._write(serializeCatalog(cur, cat.span, entries));
    return { ...r, count: entries.length };
  }

  async saveRaw(text) {
    const cat = parseCatalog(text);
    if (!cat.parsed) throw new Error(`Not saved: ${cat.error}`);
    return this._write(text);
  }

  // Build a tile for an installed app, copying its icon into CX Home.
  async addApp(appId, title) {
    if (!/^[\w.\-]+$/.test(appId)) throw new Error('bad app id');
    const cur = await this.read();
    if (!cur.parsed) throw new Error(cur.error);
    const { id: kId, title: kTitle, icon: kIcon } = cur.keys;
    if (cur.entries.some((e) => e[kId] === appId)) throw new Error('That app already has a tile');
    const iconRel = `icons/${appId}.png`;
    const script = `
      for base in /media/developer/apps/usr/palm/applications /media/cryptofs/apps/usr/palm/applications /usr/palm/applications; do
        d="$base/${appId}"; if [ -d "$d" ]; then
          icon=$(sed -n 's/.*"largeIcon"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$d/appinfo.json" | head -1)
          [ -z "$icon" ] && icon=$(sed -n 's/.*"icon"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$d/appinfo.json" | head -1)
          title=$(sed -n 's/.*"title"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$d/appinfo.json" | head -1)
          if [ -n "$icon" ] && [ -f "$d/$icon" ]; then mkdir -p ${shq(this.dir + '/icons')}; cp "$d/$icon" ${shq(this.dir + '/' + iconRel)} && echo "ICON_OK"; fi
          echo "TITLE=$title"; exit 0; fi
      done; echo NOTFOUND`;
    const out = await sshRun(this.room, script);
    if (out.includes('NOTFOUND')) throw new Error(`App folder for ${appId} was not found on the TV`);
    const foundTitle = /TITLE=(.*)/.exec(out)?.[1]?.trim();
    const template = cur.entries.find((e) => e && typeof e === 'object') || {};
    const entry = {};
    for (const [k, v] of Object.entries(template)) {
      if (typeof v === 'boolean') entry[k] = false;
      else if (typeof v === 'number') entry[k] = 0;
    }
    entry[kId] = appId;
    entry[kTitle] = title || foundTitle || appId;
    if (out.includes('ICON_OK')) {
      // follow the existing icon path style (e.g. "icons/<id>.png" or "./icons/<id>.png")
      const sampleIcon = String(template[kIcon] || '');
      entry[kIcon] = sampleIcon.startsWith('./') ? `./${iconRel}` : iconRel;
    }
    const res = await this.saveEntries([...cur.entries, entry]);
    return { ...res, entry, iconCopied: out.includes('ICON_OK') };
  }

  // The current apps.js is backed up first, so a restore can itself be undone.
  async restore(name) {
    if (!/^apps\.js\.[\w.\-]+$/.test(name)) throw new Error('bad backup name');
    const backup = this._backupName();
    await sshRun(this.room, `cd ${shq(this.dir)} && test -f ${shq(name)} && cp apps.js ${shq(backup)} && cp ${shq(name)} apps.js`);
    return { restored: name, backup };
  }

  async iconFile(name) {
    if (!/^[\w.\-]+$/.test(name)) throw new Error('bad icon name');
    return sshRun(this.room, `cat ${shq(this.dir + '/icons/' + name)}`, { binary: true });
  }

  async reload() {
    const id = this.room.cxHome?.appId;
    await this.lg.close(id).catch(() => {});
    await new Promise((r) => setTimeout(r, 1200));
    await this.lg.launch(id);
    return { reloaded: true };
  }
}
