// Finds TVs on the LAN: SSDP multicast plus a quick /24 port sweep, then
// identifies each one by model so dynamic (DHCP) IPs keep working.
import dgram from 'node:dgram';
import { httpRequest, tcpProbe, lanInterfaces } from './util.js';

function ssdpSearch(ms = 3000) {
  return new Promise((resolve) => {
    const found = new Map();
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const targets = ['ssdp:all', 'urn:samsung.com:device:RemoteControlReceiver:1',
      'urn:lge-com:service:webos-second-screen:1', 'urn:dial-multiscreen-org:service:dial:1'];
    s.on('message', (msg, rinfo) => {
      const text = msg.toString();
      const loc = /^location:\s*(.+)$/im.exec(text)?.[1]?.trim();
      const server = /^server:\s*(.+)$/im.exec(text)?.[1]?.trim() || '';
      const st = /^st:\s*(.+)$/im.exec(text)?.[1]?.trim() || '';
      const e = found.get(rinfo.address) || { ip: rinfo.address, locations: new Set(), hints: new Set() };
      if (loc) e.locations.add(loc);
      e.hints.add(`${server} ${st}`);
      found.set(rinfo.address, e);
    });
    s.on('error', () => { try { s.close(); } catch {} resolve(found); });
    s.bind(() => {
      for (const st of targets) {
        const m = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`);
        s.send(m, 1900, '239.255.255.250');
      }
    });
    setTimeout(() => { try { s.close(); } catch {} resolve(found); }, ms);
  });
}

// The /24 of each real LAN interface (Docker bridges and VPNs skipped), plus those of known TV IPs.
function localSubnets(extraHosts = []) {
  const nets = new Set();
  for (const a of lanInterfaces()) {
    if (/^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(a.address)) nets.add(a.address.split('.').slice(0, 3).join('.'));
  }
  for (const h of extraHosts) if (/^\d+\.\d+\.\d+\.\d+$/.test(h || '')) nets.add(h.split('.').slice(0, 3).join('.'));
  return [...nets].filter((n) => !n.startsWith('172.17') && !n.startsWith('172.18'));
}

async function sweep(prefixes) {
  const ips = [];
  for (const p of prefixes) for (let i = 1; i < 255; i++) ips.push(`${p}.${i}`);
  const hits = new Set();
  let idx = 0;
  const worker = async () => {
    while (idx < ips.length) {
      const ip = ips[idx++];
      const [a, b] = await Promise.all([tcpProbe(ip, 8001, 700), tcpProbe(ip, 3001, 700)]);
      if (a || b) hits.add(ip);
    }
  };
  await Promise.all(Array.from({ length: 96 }, worker));
  return hits;
}

async function identify(ip, ssdp, knownHosts) {
  // Samsung (2015+): REST info on 8001
  try {
    const r = await httpRequest(`http://${ip}:8001/api/v2/`, { timeout: 2500 });
    const d = r.json?.device;
    if (d) {
      const model = d.modelName || r.json.modelName || '';
      const year = /JU|J\d|H\d/.test(model) && !/Q/.test(model) ? 2015 : null;
      return { ip, brand: 'samsung', model, name: (d.name || r.json.name || '').replace(/^\[TV\]\s*/, ''),
        mac: d.wifiMac || '', firmware: d.firmwareVersion || '', os: d.OS || '', year,
        type: year === 2015 || /Tizen 2/i.test(r.json.version || '') ? 'samsung-legacy' : 'samsung' };
    }
  } catch {}
  // Model, name and maker from the UPnP description(s) the TV announced over SSDP
  let model = '', name = '', maker = '';
  for (const loc of ssdp?.locations || []) {
    try {
      const x = (await httpRequest(loc, { timeout: 2500 })).text || '';
      model ||= /<modelName>([^<]+)</i.exec(x)?.[1] || '';
      name ||= /<friendlyName>([^<]+)</i.exec(x)?.[1] || '';
      maker ||= /<manufacturer>([^<]+)</i.exec(x)?.[1] || '';
    } catch {}
  }
  // LG webOS: SSAP port, plus some sign that it really is an LG (other servers use 3000/3001 too)
  const [p3001, p3000] = await Promise.all([tcpProbe(ip, 3001, 900), tcpProbe(ip, 3000, 900)]);
  const lgSigns = /\blg\b|lge|webos/i.test(`${maker} ${[...(ssdp?.hints || [])].join(' ')}`) || knownHosts.has(ip) || (p3001 && p3000);
  if ((p3001 || p3000) && lgSigns) {
    return { ip, brand: 'lg', model, name, mac: '', type: 'lg' };
  }
  // Samsung 2015 (Tizen 2.3, e.g. JU6500) has no 8001 API: it is found by SSDP and
  // recognised by its encrypted-remote ports (8000/8080)
  if (/samsung/i.test(maker) && model && (await tcpProbe(ip, 8000, 900) || await tcpProbe(ip, 8080, 900))) {
    return { ip, brand: 'samsung', model, name: name.replace(/^\[TV\]\s*/, ''), mac: '', year: 2015, type: 'samsung-legacy' };
  }
  return null;
}

export async function discover(knownHosts = []) {
  const [ssdp, swept] = await Promise.all([ssdpSearch(), sweep(localSubnets(knownHosts))]);
  const ips = new Set([...swept, ...[...ssdp.values()]
    .filter((e) => [...e.hints].some((h) => /samsung|webos|lge|tizen|dial/i.test(h))).map((e) => e.ip)]);
  const known = new Set(knownHosts.filter(Boolean));
  const results = (await Promise.all([...ips].map((ip) => identify(ip, ssdp.get(ip), known)))).filter(Boolean);
  return results.sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }));
}

const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// Model codes match on their core, e.g. "QN65Q60T" within "QN65Q60TAFXZA"
export function matchRoom(rooms, dev) {
  const dm = norm(dev.model);
  return rooms.find((r) => r.model && dm && (dm.includes(norm(r.model)) || norm(r.model).includes(dm.slice(0, 8))))
    || rooms.find((r) => r.mac && dev.mac && norm(r.mac) === norm(dev.mac))
    || null;
}
