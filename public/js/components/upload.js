// Upload queue with drag & drop, per-file progress and a floating status panel.
import { h, icon, toast, plural } from '../ui.js';
import { uploadFile } from '../api.js';

const ACCEPT = /^(image\/(jpeg|png|webp|gif|tiff|avif|heic|heif)|video\/.+)$/i;
export const EXT_RE = /\.(jpe?g|png|webp|gif|tiff?|avif|heic|heif|hif|dng|cr2|cr3|crw|nef|nrw|arw|srf|sr2|raf|orf|rw2|pef|srw|x3f|3fr|iiq|erf|mrw|kdc|dcr|rwl|mp4|m4v|mov|webm|mkv|avi|3gp|3g2|mts|m2ts|mpg|mpeg|wmv|flv)$/i;
export const ACCEPT_ATTR = 'image/*,video/*,.heic,.heif,.dng,.cr2,.cr3,.nef,.arw,.raf,.orf,.rw2,.pef,.srw,.mts,.m2ts,.mkv,.avi';
const CONCURRENCY = 3;
const queue = [];
let active = 0, panel, list, header, collapsed = false;
let listeners = new Set();
let batch = { total: 0, done: 0, failed: 0, dup: 0 };

export const onUploaded = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

export function pickFiles(opts = {}) {
  const input = h('input', { type: 'file', multiple: true, accept: ACCEPT_ATTR });
  input.addEventListener('change', () => enqueue([...input.files], opts));
  input.click();
}

export function enqueue(files, { albumId } = {}) {
  const ok = files.filter((f) => EXT_RE.test(f.name) || (ACCEPT.test(f.type) && !/\.[a-z0-9]{2,5}$/i.test(f.name)));
  if (ok.length < files.length) toast(`${files.length - ok.length} file(s) skipped (not photos or videos)`);
  if (!ok.length) return;
  ensurePanel();
  for (const file of ok) {
    const bar = h('div', { style: { width: '0%' } });
    const st = h('span.st', 'Waiting');
    const row = h('div', h('div.ui', icon('image'), h('span.nm', file.name), st), h('div.pbar', bar));
    list.append(row);
    queue.push({ file, albumId, bar, st });
    batch.total++;
  }
  updateHeader();
  pump();
}

function pump() {
  while (active < CONCURRENCY && queue.length) {
    const job = queue.shift();
    active++;
    job.st.textContent = 'Uploading';
    uploadFile(job.file, { albumId: job.albumId, onProgress: (p) => { job.bar.style.width = `${Math.round(p * 95)}%`; } })
      .then((r) => {
        job.bar.style.width = '100%';
        job.st.textContent = r.duplicate ? 'Already in library' : 'Done';
        job.st.className = 'st ok';
        if (r.duplicate) batch.dup++;
        batch.done++;
        for (const fn of listeners) fn(r.photo, r);
      })
      .catch((e) => {
        job.st.textContent = e.message;
        job.st.className = 'st err';
        job.st.title = e.message;
        job.bar.style.background = 'var(--danger)';
        batch.failed++;
      })
      .finally(() => {
        active--;
        updateHeader();
        if (!queue.length && !active) finish();
        pump();
      });
  }
}

function finish() {
  const { done, failed, dup } = batch;
  toast(`${plural(done - dup, 'item')} uploaded${dup ? `, ${dup} duplicate${dup > 1 ? 's' : ''} skipped` : ''}${failed ? `, ${failed} failed` : ''}`, { type: failed && !done ? 'error' : 'info' });
  for (const fn of listeners) fn(null, { batchDone: true });
  if (!failed) setTimeout(() => { if (!active && !queue.length) closePanel(); }, 4000);
}

function ensurePanel() {
  if (panel) return;
  collapsed = false;
  header = h('div.grow');
  list = h('div.ub');
  const toggle = h('button.icon-btn', { onClick: () => { collapsed = !collapsed; list.classList.toggle('hidden', collapsed); } }, icon('more'));
  panel = h('div.upload-panel', h('div.uh', icon('upload'), header, toggle, h('button.icon-btn', { onClick: () => closePanel() }, icon('x'))), list);
  document.body.append(panel);
}
function closePanel() {
  panel?.remove();
  panel = null;
  batch = { total: 0, done: 0, failed: 0, dup: 0 };
}
function updateHeader() {
  if (!header) return;
  const finished = batch.done + batch.failed;
  header.textContent = finished < batch.total ? `Uploading ${finished + 1} of ${batch.total}` : `${plural(batch.done, 'upload')} complete`;
}

/** Full-window drag & drop. getAlbumId() lets the current page target an album. */
export function installDropZone(getOpts) {
  let depth = 0, overlay = null;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || !getOpts()) return;
    e.preventDefault();
    if (depth++ === 0) {
      overlay = h('div.drop-overlay', h('div', icon('upload'), getOpts().albumId ? 'Drop to upload to this album' : 'Drop photos to upload'));
      document.body.append(overlay);
    }
  });
  window.addEventListener('dragover', (e) => { if (hasFiles(e) && getOpts()) e.preventDefault(); });
  window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; overlay?.remove(); } });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0; overlay?.remove();
    const opts = getOpts();
    if (opts) enqueue([...e.dataTransfer.files], opts);
  });
}
