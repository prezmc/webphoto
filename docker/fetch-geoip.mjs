// Download the free DB-IP Lite country database (CC BY 4.0, https://db-ip.com) for the
// visitor analytics' country column. Run at image build time; the server reads the file
// locally and never looks anything up online. A failed download leaves no file: the app
// then just shows no countries.
import fs from 'node:fs';
import zlib from 'node:zlib';

const out = process.argv[2] || '/geo/dbip-country-lite.mmdb';
const months = [0, 1, 2].map((back) => { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - back); return d.toISOString().slice(0, 7); });
for (const m of months) {
  const url = `https://download.db-ip.com/free/dbip-country-lite-${m}.mmdb.gz`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!r.ok) { console.log(`[geoip] ${m}: HTTP ${r.status}`); continue; }
    const buf = zlib.gunzipSync(Buffer.from(await r.arrayBuffer()));
    if (buf.length < 1e6) { console.log(`[geoip] ${m}: too small (${buf.length} bytes)`); continue; }
    fs.writeFileSync(out, buf);
    console.log(`[geoip] saved DB-IP Lite ${m} (${(buf.length / 1048576).toFixed(1)} MB) to ${out}`);
    process.exit(0);
  } catch (e) { console.log(`[geoip] ${m}: ${e.message}`); }
}
console.log('[geoip] no country database: analytics will show no countries');
