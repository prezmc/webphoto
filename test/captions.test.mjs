// Caption safety tests: a caption can only ever be changed by someone typing it, on the photo
// they typed it on. Covers the API guards (expected previous caption, no blind clearing, the
// history) and, when Chrome or Chromium is installed, the viewer itself: arrowing through
// captioned photos with the Info panel open must never change a caption.
//   node test/captions.test.mjs      (CHROME_PATH=… to pick the browser; SKIP_BROWSER=1 to skip it)
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import sharp from 'sharp';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'webphoto-captions-'));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const port = await freePort();
const env = { ...process.env, STORAGE_ROOT: path.join(tmp, 'photos'), CACHE_DIR: path.join(tmp, 'cache'), DATA_DIR: path.join(tmp, 'db'),
  PORT: String(port), HOST: '127.0.0.1', FACES: 'false', PREWARM_PREVIEWS: 'false', ML_URL: '', TRUST_PROXY: '', COOKIE_SECURE: '' };
fs.mkdirSync(env.STORAGE_ROOT, { recursive: true });
const server = spawn(process.execPath, ['server/index.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });
const BASE = `http://127.0.0.1:${port}`;
for (let i = 0; i < 80; i++) { try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch {} await new Promise((r) => setTimeout(r, 250)); }
let chrome = null;
const cleanup = () => { chrome?.kill('SIGKILL'); server.kill(); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {} };
process.on('exit', cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (c, m) => { console.log(`${c ? 'PASS' : 'FAIL'}  ${m}`); if (!c) { fails++; process.exitCode = 1; } };

function client() {
  const jar = new Map();
  return async (method, url, body) => {
    const headers = { 'X-WebPhoto': '1' };
    const ck = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (ck) headers.cookie = ck;
    let b = body;
    if (body !== undefined && !(body instanceof FormData)) { headers['Content-Type'] = 'application/json'; b = JSON.stringify(body); }
    const r = await fetch(BASE + url, { method, headers, body: b, redirect: 'manual' });
    for (const sc of r.headers.getSetCookie()) { const [kv] = sc.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, data: ct.includes('json') ? await r.json() : await r.text() };
  };
}

const PW = 'P' + crypto.randomBytes(12).toString('base64url') + '9x';
const admin = client();
ok((await admin('POST', '/api/auth/setup', { username: 'admin', password: PW })).status === 200, 'setup admin');

async function upload(name, color) {
  const buf = await sharp({ create: { width: 320, height: 200, channels: 3, background: color } }).jpeg().toBuffer();
  const fd = new FormData(); fd.append('name', name); fd.append('file', new Blob([buf]), name);
  const r = await admin('POST', '/api/photos/upload', fd);
  return r.data.photo.id;
}
const caption = async (id) => (await admin('GET', `/api/photos/${id}`)).data.photo.description ?? null;
// Captions set the way a Google Takeout import sets them (straight into the database).
const dbFile = path.join(env.DATA_DIR, fs.readdirSync(env.DATA_DIR).find((f) => /\.(db|sqlite)$/.test(f)) || 'webphoto.db');
const setRaw = (id, v) => { const d = new Database(dbFile); d.prepare('UPDATE photos SET description = ? WHERE id = ?').run(v, id); d.close(); };

// ---- API ----
const a = await upload('a.jpg', { r: 10, g: 10, b: 10 });
setRaw(a, 'From the Takeout sidecar');
let r = await admin('PATCH', `/api/photos/${a}`, { description: '' });
ok(r.status === 409 && r.data.description === 'From the Takeout sidecar', 'clearing a caption without saying which one is refused (old viewers)');
ok(await caption(a) === 'From the Takeout sidecar', '…and the caption is untouched');
r = await admin('PATCH', `/api/photos/${a}`, { description: 'Typed over', expectDescription: 'Something else' });
ok(r.status === 409, 'a save based on a stale caption is refused');
ok(await caption(a) === 'From the Takeout sidecar', '…and the caption is untouched');
r = await admin('PATCH', `/api/photos/${a}`, { description: 'Edited on purpose', expectDescription: 'From the Takeout sidecar' });
ok(r.status === 200 && r.data.photo.description === 'Edited on purpose', 'a save based on the current caption works');
r = await admin('PATCH', `/api/photos/${a}`, { description: '', expectDescription: 'Edited on purpose' });
ok(r.status === 200 && await caption(a) === null, 'a deliberate clear (naming the caption) works');
r = await admin('PATCH', `/api/photos/${a}`, { description: 'New caption' });
ok(r.status === 200 && await caption(a) === 'New caption', 'adding a caption to an uncaptioned photo needs no expected value (API clients)');
r = await admin('PATCH', `/api/photos/${a}`, { favorite: true });
ok(r.status === 200 && await caption(a) === 'New caption', 'other edits leave the caption alone');
{
  const d = new Database(dbFile, { readonly: true });
  const hist = d.prepare('SELECT old_value, new_value FROM caption_history WHERE photo_id = ? ORDER BY id').all(a);
  d.close();
  ok(hist.length === 3 && hist[0].old_value === 'From the Takeout sidecar' && hist[0].new_value === 'Edited on purpose'
    && hist[1].new_value === null && hist[2].new_value === 'New caption', 'every caption change is kept in caption_history');
}

// ---- Browser: arrowing with the Info panel open ----
const chromePath = process.env.CHROME_PATH || [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
].find((p) => fs.existsSync(p));
if (process.env.SKIP_BROWSER || !chromePath) {
  console.log(`SKIP  browser tests (${chromePath ? 'SKIP_BROWSER set' : 'no Chrome/Chromium found; set CHROME_PATH'})`);
} else {
  try { await browserTests(); } catch (e) { ok(false, `browser tests crashed: ${e.stack || e}`); }
}

async function browserTests() {
  // Four photos, newest first in the grid: p3, p2, p1, p0. p1 has no caption.
  const ids = [];
  for (const [i, c] of [[200, 60, 60], [60, 200, 60], [60, 60, 200], [200, 200, 60]].entries()) ids.push(await upload(`p${i}.jpg`, { r: c[0], g: c[1], b: c[2] }));
  const caps = { [ids[0]]: 'Beach day 1998', [ids[1]]: null, [ids[2]]: 'Grandma at the lake', [ids[3]]: 'Christmas morning' };
  for (const id of ids) setRaw(id, caps[id]);

  const profile = path.join(tmp, 'chrome');
  chrome = spawn(chromePath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-gpu', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' });
  let dtPort = null;
  for (let i = 0; i < 100 && !dtPort; i++) { await sleep(100); try { dtPort = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch {} }
  if (!dtPort) throw new Error('Chrome did not start');
  const pages = await (await fetch(`http://127.0.0.1:${dtPort}/json/list`)).json();
  const ws = new WebSocket(pages.find((p) => p.type === 'page').webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0; const waiting = new Map();
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); } };
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, (m) => (m.error ? rej(new Error(m.error.message)) : res(m.result))); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const waitFor = async (expr, what, ms = 8000) => {
    for (let t = 0; t < ms; t += 100) { if (await evaluate(expr)) return true; await sleep(100); }
    throw new Error(`timed out waiting for ${what} (at ${await evaluate('location.href + " " + document.body.innerText.slice(0, 300).replace(/\\s+/g, " ")')})`);
  };
  const key = async (k, code, vk) => {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
  };
  const arrow = (dir) => (dir > 0 ? key('ArrowRight', 'ArrowRight', 39) : key('ArrowLeft', 'ArrowLeft', 37));
  const titleIs = (name) => waitFor(`document.querySelector('.viewer')?.textContent.includes(${JSON.stringify(name)}) && [...document.querySelectorAll('.viewer *')].some(e => e.children.length === 0 && e.textContent === ${JSON.stringify(name)})`, name);
  // The Info panel has loaded this photo's caption box.
  const boxShows = (text) => waitFor(`document.querySelector('.caption-box textarea')?.value === ${JSON.stringify(text)}`, `caption box to show "${text}"`);
  const allCaptions = async () => Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await caption(id)])));

  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.navigate', { url: `${BASE}/login` });
  await waitFor(`document.readyState === 'complete'`, 'login page');
  ok((await evaluate(`fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WebPhoto': '1' }, body: JSON.stringify({ username: 'admin', password: ${JSON.stringify(PW)} }) }).then(r => r.status)`)) === 200, 'browser: signed in');
  await send('Page.navigate', { url: `${BASE}/` });
  await waitFor(`document.querySelectorAll('.tile img').length >= 5`, 'the grid');
  // Record every caption save the page makes.
  await evaluate(`window.__saves = []; const of = window.fetch; window.fetch = async (u, o = {}) => { const r = await of(u, o); if (o.method === 'PATCH') window.__saves.push({ url: String(u), body: JSON.parse(o.body || '{}'), status: r.status }); return r; }; true`);
  const saves = () => evaluate('window.__saves');

  // Open p3 (the newest), then the Info panel.
  await evaluate(`[...document.querySelectorAll('.tile')].find(t => t.querySelector('img'))?.click(), true`);
  await titleIs('p3.jpg');
  await evaluate(`document.querySelector('.viewer button[title="Info (I)"]').click(), true`);
  await boxShows('Christmas morning');
  ok(true, 'browser: the caption box shows the photo\'s existing caption (it used to be empty)');

  // Arrow through every photo and back, keyboard and on-screen arrows, typing nothing.
  await arrow(1); await titleIs('p2.jpg'); await boxShows('Grandma at the lake');
  await arrow(1); await titleIs('p1.jpg'); await boxShows('');
  await evaluate(`document.querySelector('.viewer .nav.next').click(), true`); await titleIs('p0.jpg'); await boxShows('Beach day 1998');
  await evaluate(`document.querySelector('.viewer .nav.prev').click(), true`); await titleIs('p1.jpg'); await boxShows('');
  await arrow(-1); await titleIs('p2.jpg');
  await arrow(-1); await titleIs('p3.jpg');
  await evaluate(`document.querySelector('.viewer button[title="Info (I)"]').click(), true`); // close Info
  await sleep(500);
  ok((await saves()).length === 0, 'browser: arrowing with Info open (keys and on-screen arrows) and closing Info saves nothing');
  ok(JSON.stringify(await allCaptions()) === JSON.stringify(caps), 'browser: every existing caption is unchanged');

  // Type a caption on the uncaptioned photo, edit an existing one, and arrow away from each without pressing Enter.
  await evaluate(`document.querySelector('.viewer button[title="Info (I)"]').click(), true`);
  await boxShows('Christmas morning');
  await arrow(1); await titleIs('p2.jpg'); await boxShows('Grandma at the lake');
  await arrow(1); await titleIs('p1.jpg'); await boxShows('');
  await evaluate(`document.querySelector('.caption-box textarea').focus(), true`);
  await send('Input.insertText', { text: 'First bike' });
  await evaluate(`document.activeElement.blur(), true`);
  await arrow(-1); await titleIs('p2.jpg'); await boxShows('Grandma at the lake');
  await waitFor(`window.__saves.length === 1`, 'the typed caption to save');
  let s = await saves();
  ok(s[0].url.endsWith(`/api/photos/${ids[1]}`) && s[0].body.description === 'First bike' && s[0].body.expectDescription === '' && s[0].status === 200,
    'browser: a caption typed then arrowed away from is saved to the photo it was typed on');
  await evaluate(`const t = document.querySelector('.caption-box textarea'); t.focus(); t.setSelectionRange(t.value.length, t.value.length); true`);
  await send('Input.insertText', { text: ', summer 1985' });
  await evaluate(`document.activeElement.blur(), true`);
  await evaluate(`document.querySelector('.viewer .nav.prev').click(), true`); await titleIs('p3.jpg'); await boxShows('Christmas morning');
  await waitFor(`window.__saves.length === 2`, 'the edited caption to save');
  s = await saves();
  ok(s[1].url.endsWith(`/api/photos/${ids[2]}`) && s[1].body.description === 'Grandma at the lake, summer 1985' && s[1].body.expectDescription === 'Grandma at the lake',
    'browser: an edited caption is saved to its own photo, naming the caption it replaces');
  await arrow(1); await arrow(1); await arrow(1); await titleIs('p0.jpg'); await boxShows('Beach day 1998');
  await key('Escape', 'Escape', 27);
  await sleep(500);
  ok((await saves()).length === 2, 'browser: no other saves while arrowing on and closing the viewer');
  ok(JSON.stringify(await allCaptions()) === JSON.stringify({ ...caps, [ids[1]]: 'First bike', [ids[2]]: 'Grandma at the lake, summer 1985' }),
    'browser: only the two captions that were typed changed');
  ws.close();
}

// ---- Restoring lost captions from the Google Takeout export ----
await repairTests();
async function repairTests() {
  const { ZipArchive } = await import('archiver');
  const me = (await admin('GET', '/api/auth/me')).data.user;
  const img = (c) => sharp({ create: { width: 64, height: 48, channels: 3, background: c } }).jpeg().toBuffer();
  const sidecar = (title, description) => JSON.stringify({ title, description, photoTakenTime: { timestamp: '1430000000' } });
  // An export on the "NAS": one zip, a year folder and an album holding a copy of one photo.
  const exportDir = path.join(env.STORAGE_ROOT, 'Imports', 'Takeout');
  fs.mkdirSync(exportDir, { recursive: true });
  const zipFile = path.join(exportDir, 'takeout-20261201-001.zip');
  const files = {
    'Takeout/Google Photos/Photos from 2015/t1.jpg': await img({ r: 1, g: 2, b: 3 }),
    'Takeout/Google Photos/Photos from 2015/t1.jpg.json': sidecar('t1.jpg', 'Lake house, 2015'),
    'Takeout/Google Photos/Photos from 2015/t2.jpg': await img({ r: 4, g: 5, b: 6 }),
    'Takeout/Google Photos/Photos from 2015/t2.jpg.json': sidecar('t2.jpg', 'Uncle Bob’s 60th'),
    'Takeout/Google Photos/Photos from 2015/t3.jpg': await img({ r: 7, g: 8, b: 9 }),
    'Takeout/Google Photos/Photos from 2015/t3.jpg.json': sidecar('t3.jpg', 'First snow'),
    'Takeout/Google Photos/Photos from 2015/t4.jpg': await img({ r: 10, g: 11, b: 12 }),
    'Takeout/Google Photos/Photos from 2015/t4.jpg.json': sidecar('t4.jpg', ''),
  };
  await new Promise((res, rej) => {
    const out = fs.createWriteStream(zipFile); const z = new ZipArchive();
    out.on('close', res); z.on('error', rej); z.pipe(out);
    for (const [name, data] of Object.entries(files)) z.append(data, { name });
    z.finalize();
  });
  r = await admin('POST', '/api/admin/takeout', { path: 'Imports/Takeout', ownerId: me.id });
  ok(r.status === 200, 'repair: NAS Takeout import started');
  for (let i = 0; i < 100 && (await admin('GET', '/api/admin/takeout')).data.job?.running; i++) await sleep(200);
  const d = new Database(dbFile);
  const idOf = (name) => d.prepare('SELECT id FROM photos WHERE filename = ?').get(name)?.id;
  const [t1, t2, t3, t4] = ['t1.jpg', 't2.jpg', 't3.jpg', 't4.jpg'].map(idOf);
  ok(t1 && t2 && t3 && t4 && await caption(t1) === 'Lake house, 2015', 'repair: import set captions from the sidecars');
  // What the bug did: t1 and t2 wiped; t3 typed over (the old caption wasn't visible). t4 never had one.
  d.prepare('UPDATE photos SET description = NULL WHERE id IN (?, ?)').run(t1, t2);
  d.prepare("UPDATE photos SET description = 'Typed by hand' WHERE id = ?").run(t3);
  d.close();

  const scan = async (body) => {
    r = await admin('POST', '/api/admin/captions/scan', body);
    if (r.status !== 200) return r;
    for (let i = 0; i < 100 && (r = await admin('GET', '/api/admin/captions/scan')).data.job?.running; i++) await sleep(200);
    return r;
  };
  r = await scan({ path: 'Imports/Takeout', takeout: true, history: true, xmp: true });
  const rep = r.data.job?.report;
  ok(rep && rep.restore.length === 2 && rep.restore.every((e) => [t1, t2].includes(e.photoId)), 'repair: the check lists the two wiped captions to restore');
  ok(rep?.restore.find((e) => e.photoId === t1)?.caption === 'Lake house, 2015', 'repair: with the caption from the export');
  ok(rep?.differs.length === 1 && rep.differs[0].photoId === t3 && rep.differs[0].current === 'Typed by hand', 'repair: a caption typed since is listed as different, not for restoring');
  ok(await caption(t1) === null && await caption(t3) === 'Typed by hand', 'repair: the check changes nothing');

  // Between the check and the restore, someone captions t2 by hand: that must win.
  await admin('PATCH', `/api/photos/${t2}`, { description: 'Written after the check', expectDescription: '' });
  r = await admin('POST', '/api/admin/captions/restore', { items: rep.restore.map((e) => ({ photoId: e.photoId, caption: e.caption })) });
  ok(r.status === 200 && r.data.restored === 1 && r.data.skipped === 1, 'repair: restore fills only photos that still have no caption');
  ok(await caption(t1) === 'Lake house, 2015' && await caption(t2) === 'Written after the check' && await caption(t3) === 'Typed by hand' && await caption(t4) === null,
    'repair: restored t1; left the hand-written t2 and t3 and the never-captioned t4 alone');
  r = await scan({ path: 'Imports/Takeout', takeout: true, history: true, xmp: false });
  ok(r.data.job?.report?.restore.length === 0, 'repair: a second check finds nothing more to restore');

  // Caption history: a caption cleared through the app comes back from the history alone.
  await admin('PATCH', `/api/photos/${t1}`, { description: '', expectDescription: 'Lake house, 2015' });
  r = await scan({ takeout: false, history: true });
  ok(r.data.job?.report?.restore.length === 1 && r.data.job.report.restore[0].caption === 'Lake house, 2015', 'repair: a caption cleared in the app is found in the caption history');
  await admin('POST', '/api/admin/captions/restore', { items: [{ photoId: t1, caption: 'Lake house, 2015' }] });

  // An export imported from a computer (browser): the browser sends each file's caption.
  const fd = new FormData();
  fd.append('meta', JSON.stringify({ ownerId: me.id, source: 'takeout-20261201-002.zip:Takeout/Google Photos/Trip/b1.jpg', name: 'b1.jpg', sidecar: { title: 'b1.jpg', description: 'Boat ride', takenAt: 1430000000000 } }));
  fd.append('file', new Blob([await img({ r: 13, g: 14, b: 15 })]), 'b1.jpg');
  r = await admin('POST', '/api/admin/takeout/item', fd);
  const b1 = r.data.photoId;
  ok(r.status === 200 && await caption(b1) === 'Boat ride', 'repair: browser-imported photo has its caption');
  setRaw(b1, null);
  r = await admin('POST', '/api/admin/captions/check', { items: [{ source: 'takeout-20261201-002.zip:Takeout/Google Photos/Trip/b1.jpg', description: 'Boat ride' }] });
  ok(r.data.report?.restore.length === 1 && r.data.report.restore[0].photoId === b1, 'repair: browser export check finds the wiped caption');
  r = await admin('POST', '/api/admin/captions/check', { items: [{ source: 'Downloads/Takeout 2/Google Photos/Trip/b1.jpg', description: 'Boat ride' }] });
  ok(r.data.report?.restore.length === 1 && r.data.report.restore[0].photoId === b1, 'repair: matched by its place in the export even when re-picked as a folder');
  ok(await caption(b1) === null, 'repair: checking from the browser changes nothing');
}

if (fails) console.log(`\n${fails} failed\n--- server log ---\n${serverLog.slice(-3000)}`);
else console.log('\nAll caption tests passed');
process.exit(fails ? 1 : 0);
