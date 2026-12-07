// Memories: a strip of cards above the timeline, opening a full-screen story player.
import { h, icon, longDate } from '../ui.js';
import { get, libraryUrls } from '../api.js';
import { openViewer } from './viewer.js';

export function memoriesStrip(ctx) {
  const el = h('div.memories.hidden');
  const d = new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  get(`/api/memories?date=${date}`).then(({ memories }) => {
    if (!memories.length || localStorage.getItem('wp.memHidden') === date) return;
    el.replaceChildren(
      ...memories.map((m) => h('button.memory-card', { onClick: () => openStory(memories, memories.indexOf(m), ctx) },
        h('img', { src: libraryUrls.img(m.cover, 'thumb'), alt: '', loading: 'lazy' }),
        h('div.mc-text', h('b', m.title), h('span', m.subtitle)))),
      h('button.icon-btn.mem-hide', { title: 'Hide memories for today', onClick: () => { localStorage.setItem('wp.memHidden', date); el.remove(); } }, icon('x')));
    el.classList.remove('hidden');
  }).catch(() => {});
  return el;
}

const STORY_MS = 5000;

export function openStory(memories, start, ctx) {
  let mi = start, pi = 0, timer = null, startedAt = 0, elapsed = 0, paused = false;
  const imgA = h('img.story-img', { alt: '' });
  const bars = h('div.story-bars');
  const head = h('div.story-head');
  const date = h('div.story-date');
  const pauseBtn = h('button.icon-btn', { title: 'Pause (Space)', onClick: () => togglePause() }, icon('pause'));
  const root = h('div.story',
    h('div.story-bg'),
    imgA,
    h('div.story-top', bars, h('div.row', head, h('div.spacer'), pauseBtn,
      h('button.icon-btn', { title: 'Open in viewer', onClick: () => openInViewer() }, icon('image')),
      h('button.icon-btn', { title: 'Close (Esc)', onClick: () => close() }, icon('x')))),
    date,
    h('button.story-tap.left', { 'aria-label': 'Previous', onClick: () => step(-1) }),
    h('button.story-tap.right', { 'aria-label': 'Next', onClick: () => step(1) }));
  document.body.append(root);
  document.body.style.overflow = 'hidden';

  const mem = () => memories[mi];
  function draw() {
    const m = mem(), p = m.photos[pi];
    head.replaceChildren(h('b', m.title), h('span', m.subtitle));
    date.textContent = longDate(p.takenAt);
    bars.replaceChildren(...m.photos.map((_, i) => h('div', h('i', { style: { width: i < pi ? '100%' : '0%' } }))));
    const next = new Image();
    next.onload = () => { imgA.src = next.src; imgA.classList.remove('kb'); void imgA.offsetWidth; imgA.classList.add('kb'); };
    next.src = libraryUrls.img(p, 'preview');
    root.querySelector('.story-bg').style.backgroundImage = `url("${libraryUrls.img(p, 'thumb')}")`;
    const n = m.photos[pi + 1];
    if (n) new Image().src = libraryUrls.img(n, 'preview');
    elapsed = 0; run();
  }
  function run() {
    cancelAnimationFrame(timer);
    startedAt = performance.now() - elapsed;
    const bar = bars.children[pi]?.firstChild;
    const tick = (t) => {
      if (paused) return;
      elapsed = t - startedAt;
      if (bar) bar.style.width = `${Math.min(100, (elapsed / STORY_MS) * 100)}%`;
      if (elapsed >= STORY_MS) return step(1);
      timer = requestAnimationFrame(tick);
    };
    timer = requestAnimationFrame(tick);
  }
  function step(d) {
    pi += d;
    if (pi >= mem().photos.length) { if (mi < memories.length - 1) { mi++; pi = 0; } else return close(); }
    if (pi < 0) { if (mi > 0) { mi--; pi = mem().photos.length - 1; } else pi = 0; }
    draw();
  }
  function togglePause() {
    paused = !paused;
    pauseBtn.replaceChildren(icon(paused ? 'play' : 'pause'));
    root.classList.toggle('paused', paused);
    if (!paused) run();
  }
  function openInViewer() {
    const m = mem();
    if (!paused) togglePause();
    root.classList.add('hidden');
    openViewer({ photos: m.photos.slice(), index: pi, urls: libraryUrls, mode: 'library', userId: ctx.user.id, onClose: () => root.classList.remove('hidden') });
  }
  function onKey(e) {
    if (root.classList.contains('hidden')) return;
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowRight') step(1);
    else if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === ' ') { e.preventDefault(); togglePause(); }
    else return;
    e.stopPropagation();
  }
  document.addEventListener('keydown', onKey, true);
  function close() {
    cancelAnimationFrame(timer);
    document.removeEventListener('keydown', onKey, true);
    root.remove();
    document.body.style.overflow = '';
  }
  draw();
}
