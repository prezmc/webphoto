// Google Takeout import from this computer: pick the extracted folder(s) or the .zip
// files, the browser reads Google's sidecars, plans the import with the same rules as
// the server (takeout-plan.js) and uploads one photo at a time. Re-picking the same
// export resumes: files already imported are skipped.
import { h, icon, toast, toastError, plural, bytes } from '../ui.js';
import { post, patch } from '../api.js';
import { reportBrowserImport } from '../import-tracker.js';
import { openZip } from '../zip-reader.js';
import { hashBlob } from '../sha256.js';
import { ALL_EXT, extname, dirname, basename, lower, parseSidecar, isAlbumMeta, planImport } from '../takeout-plan.js';

const CONCURRENCY = 3;
const n = (x) => (x || 0).toLocaleString();

/** "My Backup/Takeout 3/Google Photos/Trip" → "Takeout/Google Photos/Trip", so parts merge. */
function normaliseDir(dir) {
  const parts = dir.split('/');
  const i = parts.findIndex((p) => /^takeout(\s*[-_ ]?\(?\d+\)?)?$/i.test(p));
  return (i >= 0 ? ['Takeout', ...parts.slice(i + 1)] : parts).join('/') || '.';
}

/** Read the export into folders → { sidecars, meta, media } (media items carry how to get their bytes). */
export async function readExport(picked, onProgress) {
  const folders = new Map();
  const folder = (d) => folders.get(d) || folders.set(d, { sidecars: [], meta: null, media: [] }).get(d);
  const jsons = []; // { dir, name, read() }
  let media = 0, zips = 0, totalBytes = 0, jsonBytes = 0;
  const other = new Map(); // extension → { count, bytes } for files that aren't imported
  const countOther = (name, size) => { const ext = lower(extname(name)) || '(no extension)'; const o = other.get(ext) || other.set(ext, { count: 0, bytes: 0 }).get(ext); o.count++; o.bytes += size; };
  for (const f of picked) {
    if (/\.zip$/i.test(f.name)) {
      const z = await openZip(f);
      zips++;
      for (const e of z.entries) {
        const dir = dirname(e.name), name = basename(e.name);
        const ext = lower(extname(name));
        totalBytes += e.size;
        if (ext === '.json') { jsonBytes += e.size; if (e.size <= 1e6) jsons.push({ dir, name, read: () => z.text(e) }); }
        else if (ALL_EXT.has(ext)) { folder(dir).media.push({ source: `${f.name}:${e.name}`, name, size: e.size, blob: () => z.blob(e) }); media++; }
        else countOther(name, e.size);
      }
    } else {
      const rel = f.webkitRelativePath || f.name;
      const dir = normaliseDir(dirname(rel)), name = f.name;
      const ext = lower(extname(name));
      totalBytes += f.size;
      if (ext === '.json') { jsonBytes += f.size; if (f.size <= 1e6) jsons.push({ dir, name, read: () => f.text() }); }
      else if (ALL_EXT.has(ext)) { folder(dir).media.push({ source: rel, name, size: f.size, blob: async () => f }); media++; }
      else countOther(name, f.size);
    }
    onProgress({ phase: 'listing', media, zips });
  }
  // Google's details: many small JSON files, read a few at a time.
  let done = 0, sidecars = 0;
  const queue = [...jsons];
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (queue.length) {
      const j = queue.shift();
      try {
        const data = JSON.parse(await j.read());
        if (isAlbumMeta(j.name, data)) folder(j.dir).meta = data;
        else { const sc = parseSidecar(data); if (sc) { folder(j.dir).sidecars.push({ name: j.name, data: sc }); sidecars++; } }
      } catch {}
      if (++done % 200 === 0) onProgress({ phase: 'details', done, total: jsons.length, media, zips });
    }
  }));
  return { folders, media, zips, sidecars, totalBytes, jsonBytes, other };
}

function sendItem(form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/admin/takeout/item');
    xhr.setRequestHeader('X-WebPhoto', '1');
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded);
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(Object.assign(new Error(data?.error || `Upload failed (${xhr.status})`), { status: xhr.status }));
    };
    xhr.onerror = () => reject(Object.assign(new Error('Network error'), { status: 0 }));
    xhr.send(form);
  });
}

/**
 * The "On this computer" panel. getOptions() → { ownerId, includeEdited, includeLiveVideos }.
 * setBusy(bool) lets the caller lock its controls while an import runs.
 * There is one panel per tab: the import keeps running when you leave Admin, and the
 * page shows the same panel (progress and all) when you come back.
 */
let panel = null;
/** The options of the import running (or just finished) in this tab, if any. */
export const computerImportOptions = () => panel?.options || null;
export function computerImport(hooks) {
  panel ||= createPanel();
  panel.bind(hooks);
  return panel;
}

function createPanel() {
  let getOptions = () => ({}), setBusy = null;
  const folderIn = h('input', { type: 'file', webkitdirectory: '', multiple: true, class: 'hidden' });
  const zipIn = h('input', { type: 'file', accept: '.zip,application/zip', multiple: true, class: 'hidden' });
  const status = h('div.stack');
  let picked = null, plan = null, state = null, stop = false, running = false, lastOptions = null;

  const pickers = h('div.row', { style: { flexWrap: 'wrap', gap: '8px' } },
    h('button.btn.primary', { onClick: () => folderIn.click() }, icon('folder'), 'Choose folder…'),
    h('button.btn', { onClick: () => zipIn.click() }, icon('file'), 'Choose .zip files…'),
    h('span.muted.small', 'Pick the extracted Takeout folder, or select all the zip parts at once.'));

  folderIn.addEventListener('change', () => { if (folderIn.files.length) load([...folderIn.files], 'folder'); folderIn.value = ''; });
  zipIn.addEventListener('change', () => { if (zipIn.files.length) load([...zipIn.files], 'zips'); zipIn.value = ''; });

  async function load(files, kind) {
    if (running) return;
    picked = { files, kind };
    plan = null;
    status.replaceChildren(h('div.row', h('div.spinner', { style: { width: '14px', height: '14px' } }), h('span', 'Reading the export…')));
    const line = status.querySelector('span');
    try {
      const r = await readExport(files, (p) => {
        line.textContent = p.phase === 'listing' ? `Reading the export… ${n(p.media)} photos & videos found${p.zips ? ` in ${plural(p.zips, 'zip')}` : ''}`
          : `Reading Google’s details… ${n(p.done)} of ${n(p.total)}`;
      });
      if (!r.media) {
        status.replaceChildren(h('p.muted', { style: { margin: 0 } }, kind === 'zips'
          ? 'No photos or videos in those zip files. Make sure they are the Google Photos Takeout zips.'
          : 'No photos or videos in that folder. Pick the “Takeout” folder (or the folder holding it).'));
        return;
      }
      plan = { ...r, items: planImport(r.folders, getOptions()) };
      drawSummary();
    } catch (e) { status.replaceChildren(h('p.muted', { style: { margin: 0 } }, `Couldn’t read the export: ${e.message}`)); }
  }

  function summaryNumbers() {
    const items = planImport(plan.folders, getOptions()); // options may have changed since picking
    plan.items = items;
    // Only an estimate for the summary: the import itself compares file contents.
    const keyOf = (m) => `${lower(m.name)}|${m.size}|${m.sidecar?.takenAt ?? ''}`;
    const toImport = items.filter((m) => !m.skip);
    const albums = new Set(toImport.filter((m) => m.album).map((m) => m.album.title));
    const firstSize = new Map();
    let copyBytes = 0, copies = 0;
    for (const m of toImport) { const k = keyOf(m); if (firstSize.has(k)) { copyBytes += m.size; copies++; } else firstSize.set(k, m.size); }
    const size = [...firstSize.values()].reduce((a, b) => a + b, 0);
    const skipped = { trash: 0, edited: 0, live: 0 }, skippedBytes = { trash: 0, edited: 0, live: 0 };
    for (const m of items) if (m.skip) { skipped[m.skip]++; skippedBytes[m.skip] += m.size; }
    // Google details with no matching file: usually items Google left out, or file types not imported.
    const used = new Set(items.map((m) => m.sidecar).filter(Boolean));
    const orphans = new Map();
    for (const f of plan.folders.values()) for (const sc of f.sidecars) if (!used.has(sc.data)) {
      const ext = lower(extname(sc.data.title)) || '(no extension)';
      orphans.set(ext, (orphans.get(ext) || 0) + 1);
    }
    return { toImport, albums, unique: firstSize.size, skipped, skippedBytes, size, copies, copyBytes, orphans };
  }

  function drawSummary() {
    const s = summaryNumbers();
    const skipped = [s.skipped.edited && `${n(s.skipped.edited)} edited copies`, s.skipped.live && `${n(s.skipped.live)} Live Photo clips`, s.skipped.trash && `${n(s.skipped.trash)} in Google’s trash`].filter(Boolean).join(', ');
    const otherBytes = [...plan.other.values()].reduce((a, o) => a + o.bytes, 0);
    const otherCount = [...plan.other.values()].reduce((a, o) => a + o.count, 0);
    const skippedTotal = s.skippedBytes.edited + s.skippedBytes.live + s.skippedBytes.trash;
    const rows = [
      ['To upload', s.size, `${n(s.unique)} photos & videos`],
      s.copies ? ['Album copies', s.copyBytes, `${s.copies === 1 ? '1 repeat of a photo' : `${n(s.copies)} repeats of photos`} in album folders (estimate) — each file is checked by its contents first; only exact copies are added to albums instead of uploaded again`] : null,
      skippedTotal ? ['Skipped', skippedTotal, skipped] : null,
      otherCount ? ['Not imported', otherBytes, `${otherCount === 1 ? '1 other file' : `${n(otherCount)} other files`}: ${[...plan.other.entries()].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 6).map(([ext, o]) => `${ext} ×${n(o.count)}`).join(', ')}`] : null,
      plan.jsonBytes ? ['Google details', plan.jsonBytes, 'the .json files read for dates, places and captions'] : null,
    ].filter(Boolean);
    const orphanCount = [...s.orphans.values()].reduce((a, b) => a + b, 0);
    status.replaceChildren(...[
      h('div.kv',
        h('span.k', 'Export'), h('span', `${picked.kind === 'zips' ? plural(plan.zips, 'zip file') : 'Folder'} · ${bytes(plan.totalBytes)} · ${n(plan.media)} photo & video files · ${n(plan.sidecars)} Google details`),
        h('span.k', 'To import'), h('span', h('b', `${n(s.unique)} photos & videos (${bytes(s.size)})`)),
        h('span.k', 'Albums'), h('span', s.albums.size ? `${plural(s.albums.size, 'album')} recreated` : 'None')),
      h('details.size-breakdown', { open: true }, h('summary', `Where the ${bytes(plan.totalBytes)} goes`),
        h('table.tbl', h('tbody', rows.map(([k, b, what]) => h('tr', h('td', h('b', k)), h('td.mono', { style: { whiteSpace: 'nowrap' } }, bytes(b)), h('td.muted', what))))),
        orphanCount ? h('p.muted.small', `${orphanCount === 1 ? '1 Google detail file has' : `${n(orphanCount)} Google detail files have`} no matching photo in this export (${[...s.orphans.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([e, c]) => `${e} ×${n(c)}`).join(', ')}). `
          + 'Usually these are photos shared with you by others, which Takeout doesn’t include, or parts of the export that weren’t picked.') : null),
      h('div.row', { style: { gap: '8px' } },
        h('button.btn.primary', { onClick: () => start() }, icon('upload'), 'Start import'),
        h('button.btn.ghost', { onClick: () => { picked = plan = null; status.replaceChildren(); } }, 'Choose a different export')),
      h('p.muted.small', { style: { margin: 0 } }, 'Keep this tab open while it runs. If it stops, pick the same export again: files already imported are skipped.')].filter(Boolean));
  }

  async function start() {
    const opt = lastOptions = getOptions();
    const { toImport } = summaryNumbers();
    running = true; stop = false;
    setBusy?.(true);
    const label = picked.kind === 'zips'
      ? `${picked.files[0].name}${picked.files.length > 1 ? ` + ${picked.files.length - 1} more` : ''}`
      : (picked.files[0].webkitRelativePath || '').split('/')[0] || 'Folder';
    const wake = await navigator.wakeLock?.request('screen').catch(() => null);
    const beforeUnload = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', beforeUnload);
    state = { total: toImport.length, checking: false, checkDone: 0, checkTotal: 0, done: 0, imported: 0, duplicates: 0, already: 0, linked: 0, failed: 0, albumPhotos: 0, albumsCreated: 0, bytesDone: 0, bytesTotal: 0, errors: [], current: new Set(), startedAt: Date.now(), label };
    const draw = drawProgress();
    const timer = setInterval(draw, 500);
    // The server keeps a record of the run (Admin → Recent imports), updated as it goes.
    const runStats = () => {
      const { total, done, imported, duplicates, already, linked, failed, albumsCreated, albumPhotos, bytesDone, bytesTotal } = state;
      return { total, done, imported, duplicates, already, linked, failed, albumsCreated, albumPhotos, bytesDone, bytesTotal };
    };
    const runId = await post('/api/admin/imports', { ownerId: opt.ownerId, label, stats: runStats() }).then((r) => r.id).catch(() => null);
    const beat = runId && setInterval(() => patch(`/api/admin/imports/${runId}`, { stats: runStats() }).catch(() => {}), 5000);
    let runError = null;
    const tzOffset = new Date().getTimezoneOffset();
    try {
      // Fingerprint every file by its contents (read here, nothing is sent). Files are only
      // ever treated as the same photo when their bytes are identical, never by name.
      state.checking = true;
      state.checkTotal = toImport.reduce((t, m) => t + (m.size || 0), 0);
      const hashed = [];
      for (const m of toImport) {
        if (stop) break;
        state.current.add(m.name);
        try { hashed.push({ ...m, hash: await hashBlob(await m.blob(), (b) => { state.checkDone += b; }) }); } catch (e) {
          state.failed++; state.done++;
          if (state.errors.length < 200) state.errors.push({ file: m.source, error: `Could not read: ${e.message}` });
        } finally { state.current.delete(m.name); }
      }
      state.checking = false;
      // What earlier runs already imported (same place in the export and same contents),
      // and contents already in the library under any name.
      const done = new Set(), have = new Set();
      for (let i = 0; i < hashed.length && !stop; i += 2000) {
        const r = await post('/api/admin/takeout/check', { ownerId: opt.ownerId, items: hashed.slice(i, i + 2000).map((m) => ({ source: m.source, hash: m.hash })) });
        for (const x of r.done) done.add(x);
        for (const x of r.have) have.add(x);
      }
      // The same photo in several folders (year + albums) is uploaded once; the rest link to it.
      const first = new Set();
      const work = [], linkOnly = [];
      for (const m of hashed) {
        if (done.has(m.source)) { if (m.album) linkOnly.push(m); else { state.already++; state.done++; } continue; }
        if (have.has(m.hash)) { linkOnly.push({ ...m, inLibrary: true }); continue; }
        if (first.has(m.hash)) { linkOnly.push({ ...m, copy: true }); continue; }
        first.add(m.hash);
        work.push(m);
        state.bytesTotal += m.size;
      }
      const tally = (r) => {
        if (r.status === 'imported') state.imported++;
        else if (r.status === 'duplicate') state.duplicates++;
        else if (r.status === 'linked') state.linked++;
        else state.already++;
        state.albumPhotos += r.albumAdded || 0;
        if (r.albumCreated) state.albumsCreated++;
      };
      const meta = (m) => ({ ownerId: opt.ownerId, source: m.source, hash: m.hash, name: m.name, sidecar: m.sidecar, album: m.album, tzOffset });
      // Network blips, a restarting server and a busy proxy are retried; real errors are not.
      const transient = (e) => !e.status || e.status >= 500 || e.status === 429;
      async function retrying(fn) {
        for (let attempt = 0; ; attempt++) {
          try { return await fn(); } catch (e) {
            if (attempt >= 4 || stop || !transient(e)) throw e;
            await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
          }
        }
      }
      async function upload(m) {
        for (let attempt = 0; ; attempt++) {
          let sent = 0; // this file's bytes counted so far (uploads run in parallel)
          const count = (loaded) => { state.bytesDone += loaded - sent; sent = loaded; };
          try {
            const form = new FormData();
            form.append('meta', JSON.stringify(meta(m)));
            form.append('file', await m.blob(), m.name);
            const r = await sendItem(form, count);
            count(m.size);
            return r;
          } catch (e) {
            count(0);
            if (attempt >= 4 || stop || !transient(e)) throw e;
            await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
          }
        }
      }
      async function runPool(list, fn) {
        const queue = [...list];
        await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
          while (queue.length && !stop) {
            const m = queue.shift();
            state.current.add(m.name);
            try { tally(await fn(m)); } catch (e) {
              state.failed++;
              if (state.errors.length < 200) state.errors.push({ file: m.source, error: e.message });
            } finally { state.current.delete(m.name); state.done++; }
          }
        }));
      }
      await runPool(work, upload);
      // Album copies and files from earlier runs: no upload, just album membership.
      await runPool(linkOnly, async (m) => {
        const form = new FormData();
        form.append('meta', JSON.stringify(meta(m)));
        try {
          const r = await retrying(() => sendItem(form));
          // Linked to identical bytes: an album copy of a file sent this run, or already in the library.
          return r.status === 'linked' && !m.copy ? { ...r, status: 'duplicate' } : r;
        } catch (e) {
          // Its first copy failed, or the library's copy was just deleted: send this one.
          if (e.status === 400 && (m.copy || m.inLibrary)) return upload(m);
          throw e;
        }
      });
    } catch (e) { runError = e.message; toastError(e); } finally {
      clearInterval(timer);
      clearInterval(beat);
      running = false;
      setBusy?.(false);
      window.removeEventListener('beforeunload', beforeUnload);
      wake?.release?.().catch(() => {});
      state.finished = Date.now();
      draw();
      if (runId) patch(`/api/admin/imports/${runId}`, { stats: runStats(), state: runError ? 'failed' : stop ? 'stopped' : 'finished', error: runError }).catch(() => {});
      if (!stop) toast(`Google Photos import finished: ${n(state.imported)} new photos`);
    }
  }

  function drawProgress() {
    return () => {
      const s = state;
      const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
      const secs = (Date.now() - s.startedAt) / 1000;
      const rate = secs > 5 ? s.bytesDone / secs : 0;
      const left = rate && s.bytesTotal > s.bytesDone ? (s.bytesTotal - s.bytesDone) / rate : 0;
      const eta = left > 90 ? `about ${left > 5400 ? `${Math.round(left / 3600)} h` : `${Math.round(left / 60)} min`} left` : left ? 'almost done' : '';
      const finished = !!s.finished;
      reportBrowserImport({ running: !finished, done: s.done, total: s.total, imported: s.imported, failed: s.failed, startedAt: s.startedAt, finishedAt: s.finished || null, stopped: stop, label: s.label });
      status.replaceChildren(...[
        h('div.kv',
          h('span.k', 'Status'), h('span', finished ? (stop ? 'Stopped — pick the same export again to continue' : 'Finished') : h('span.row', h('div.spinner', { style: { width: '14px', height: '14px' } }),
            s.checking ? `Checking files… ${s.checkTotal ? Math.round((s.checkDone / s.checkTotal) * 100) : 0}% (${bytes(s.checkDone)} of ${bytes(s.checkTotal)} read on this computer)` : `Importing… ${pct}%`)),
          h('span.k', 'Progress'), h('span', `${n(s.done)} of ${n(s.total)}${s.bytesTotal ? ` · ${bytes(s.bytesDone)} of ${bytes(s.bytesTotal)} uploaded` : ''}${!finished && eta ? ` · ${eta}` : ''}`),
          h('span.k', 'Imported'), h('span', `${n(s.imported)} new${s.duplicates ? ` · ${n(s.duplicates)} already in the library` : ''}${s.already ? ` · ${n(s.already)} from a previous run` : ''}`),
          h('span.k', 'Albums'), h('span', `${n(s.albumsCreated)} created · ${n(s.albumPhotos)} photos placed${s.linked ? ` (${s.linked === 1 ? '1 was a copy' : `${n(s.linked)} were copies`} of a photo already uploaded)` : ''}`),
          h('span.k', 'Failed'), h('span', n(s.failed)),
          !finished && s.current.size ? h('span.k', s.checking ? 'Reading' : 'Uploading') : null, !finished && s.current.size ? h('span.mono.small', [...s.current].join(', ')) : null),
        finished ? null : h('div.meter', h('div', { style: { width: `${pct}%` } })),
        s.errors.length ? h('details', h('summary', plural(s.errors.length, 'problem')),
          h('div.mono.small', { style: { maxHeight: '240px', overflow: 'auto' } }, s.errors.map((e) => h('div', `${e.file} — ${e.error}`)))) : null,
        finished ? h('div', h('button.btn', { onClick: () => { picked = plan = state = null; status.replaceChildren(); reportBrowserImport(null); } }, 'Done'))
          : h('div', h('button.btn.sm', { onClick: () => { stop = true; toast('Stopping after the files in progress…'); } }, icon('x'), 'Stop'))].filter(Boolean));
    };
  }

  return {
    el: h('div.stack', pickers, folderIn, zipIn, status),
    /** Options changed: refresh the summary (only before starting). */
    refresh: () => { if (plan && !running && !state?.finished) drawSummary(); },
    /** Attach to the page now showing the panel. */
    bind(hooks) {
      ({ getOptions, setBusy } = hooks);
      if (running) setBusy?.(true);
    },
    get running() { return running; },
    get options() { return running || state?.finished ? lastOptions : null; },
  };
}
