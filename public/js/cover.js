// Album cover framing: a focal point (x, y: 0–1, as CSS object-position) and a zoom (>= 1).
// Covers are the existing thumbnails shown with object-fit: cover; the framing only adds
// object-position and a scale() around the same point, so it adapts to any card shape.
import { h, icon, openModal, toast, toastError } from './ui.js';
import { patch } from './api.js';

export const ZOOM_MAX = 4;
const ZOOM_SHARP = 1.25; // from this zoom the 720px thumbnail looks soft: use the 2048px preview

/** Image size for a cover with this framing. */
export const coverVariant = (frame) => (frame && frame.zoom >= ZOOM_SHARP ? 'preview' : 'thumb');

/** Put a framing on an <img> that fills its box with object-fit: cover (see .framed in app.css). */
export function applyFrame(img, frame) {
  const f = frame || { x: 0.5, y: 0.5, zoom: 1 };
  img.classList.add('framed');
  img.style.setProperty('--fx', `${(f.x * 100).toFixed(2)}%`);
  img.style.setProperty('--fy', `${(f.y * 100).toFixed(2)}%`);
  img.style.setProperty('--fz', String(f.zoom));
  return img;
}

/** A cover <img>: imgUrl(photo, variant) gives the address (library or share link). */
export function coverImg(imgUrl, cover, frame) {
  return applyFrame(h('img', { src: imgUrl(cover, coverVariant(frame)), alt: '', loading: 'lazy', decoding: 'async' }), frame);
}

/** The aspect ratio (w / h) of album cards in the current theme. */
function cardAspect() {
  const probe = h('div.album-card', { style: { position: 'absolute', visibility: 'hidden', width: '300px' } }, h('div.cover'));
  document.body.append(probe);
  const r = probe.firstChild.getBoundingClientRect();
  probe.remove();
  return r.width && r.height ? r.width / r.height : 1;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const same = (a, b) => Math.abs(a - b) < 1e-4;

/**
 * Pan and zoom an album's cover. album: { id, cover: { id, version }, coverFrame }.
 * Resolves with the saved album JSON, or null when cancelled.
 */
export function coverEditor(album, imgUrl, { title = 'Adjust cover' } = {}) {
  return new Promise((resolve) => {
    const start = album.coverFrame || { x: 0.5, y: 0.5, zoom: 1 };
    const st = { ...start };
    let saved = null;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

    const img = h('img', { src: imgUrl(album.cover, 'preview'), alt: '', draggable: false });
    const ar = cardAspect();
    const frameEl = h('div.cover-edit-frame', {
      tabindex: 0, role: 'application',
      'aria-label': 'Cover photo. Drag, or use the arrow keys, to move it. Plus and minus zoom in and out.',
      style: { aspectRatio: String(ar), width: `min(100%, 420px, calc(56vh * ${ar.toFixed(4)}))` },
    }, img, h('div.cover-edit-grid', { 'aria-hidden': 'true' }));
    // The same framing in other card shapes (themes and the WordPress plugin use different ones).
    const shapes = [['1 / 1', 'Square'], ['4 / 3', 'Landscape'], ['4 / 5', 'Portrait'], ['3 / 2', 'Wide']];
    const minis = shapes.map(([ar]) => h('img', { src: imgUrl(album.cover, 'thumb'), alt: '', draggable: false }));
    const miniRow = h('div.cover-edit-minis', { 'aria-hidden': 'true' },
      shapes.map(([ar, label], i) => h('figure', h('div.cover-edit-mini', { style: { aspectRatio: ar } }, minis[i]), h('figcaption', label))));

    const slider = h('input', { type: 'range', min: 1, max: ZOOM_MAX, step: 0.01, value: st.zoom, 'aria-label': 'Zoom' });
    const zoomOut = h('button.icon-btn', { type: 'button', title: 'Zoom out', 'aria-label': 'Zoom out' }, h('span.cover-edit-pm', '−'));
    const zoomIn = h('button.icon-btn', { type: 'button', title: 'Zoom in', 'aria-label': 'Zoom in' }, h('span.cover-edit-pm', '+'));
    const resetBtn = h('button.btn.sm', { type: 'button' }, icon('undo'), 'Reset');

    // ---- Geometry: the photo is drawn at (cover-fit size × zoom), placed like object-position. ----
    function geom() {
      const r = frameEl.getBoundingClientRect();
      const nw = img.naturalWidth || 1, nh = img.naturalHeight || 1;
      const s = Math.max(r.width / nw, r.height / nh);
      return { r, w: nw * s * st.zoom, h: nh * s * st.zoom };
    }
    // Move the photo by (dx, dy) screen pixels.
    function pan(dx, dy) {
      const g = geom();
      const ox = g.r.width - g.w, oy = g.r.height - g.h; // <= 0: how far it hangs over the edges
      if (ox < -0.5) st.x = clamp((st.x * ox + dx) / ox, 0, 1);
      if (oy < -0.5) st.y = clamp((st.y * oy + dy) / oy, 0, 1);
      draw();
    }
    // Zoom to z, keeping the photo point under (px, py) (frame pixels; default the focal point) still.
    function zoomTo(z, px, py) {
      z = clamp(z, 1, ZOOM_MAX);
      const g = geom();
      if (px == null) { px = st.x * g.r.width; py = st.y * g.r.height; }
      const left = st.x * (g.r.width - g.w), top = st.y * (g.r.height - g.h);
      const u = (px - left) / g.w, v = (py - top) / g.h;
      const k = z / st.zoom;
      const w2 = g.w * k, h2 = g.h * k;
      const ox = g.r.width - w2, oy = g.r.height - h2;
      st.zoom = z;
      if (ox < -0.5) st.x = clamp((px - u * w2) / ox, 0, 1);
      if (oy < -0.5) st.y = clamp((py - v * h2) / oy, 0, 1);
      draw();
    }
    function draw(animate = false) {
      frameEl.classList.toggle('animate', animate && !reduce);
      applyFrame(img, st);
      minis.forEach((m) => applyFrame(m, st));
      slider.value = st.zoom;
      frameEl.setAttribute('aria-valuetext', `Zoom ${Math.round(st.zoom * 100)}%`);
      resetBtn.disabled = same(st.x, 0.5) && same(st.y, 0.5) && same(st.zoom, 1);
    }

    // ---- Pointer: one finger / mouse pans, two fingers pinch. ----
    const pts = new Map();
    let pinch = null;
    const local = (e) => { const r = frameEl.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    frameEl.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      try { frameEl.setPointerCapture(e.pointerId); } catch {}
      pts.set(e.pointerId, local(e));
      frameEl.classList.add('dragging');
      frameEl.classList.remove('animate');
      if (pts.size === 2) {
        const [a, b] = [...pts.values()];
        pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, z: st.zoom, m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
      }
    });
    frameEl.addEventListener('pointermove', (e) => {
      const prev = pts.get(e.pointerId);
      if (!prev) return;
      const p = local(e);
      pts.set(e.pointerId, p);
      if (pinch && pts.size >= 2) {
        const [a, b] = [...pts.values()];
        const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        pan(m[0] - pinch.m[0], m[1] - pinch.m[1]);
        pinch.m = m;
        zoomTo(pinch.z * (Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch.d), m[0], m[1]);
      } else if (!pinch) pan(p[0] - prev[0], p[1] - prev[1]);
    });
    const up = (e) => {
      pts.delete(e.pointerId);
      if (pts.size < 2) pinch = null;
      if (!pts.size) frameEl.classList.remove('dragging');
    };
    frameEl.addEventListener('pointerup', up);
    frameEl.addEventListener('pointercancel', up);
    // Scroll wheel, and trackpad pinch (which browsers send as a wheel event with ctrlKey).
    frameEl.addEventListener('wheel', (e) => {
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const k = Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0015));
      const [px, py] = local(e);
      zoomTo(st.zoom * k, px, py);
    }, { passive: false });
    // Safari's own trackpad pinch events.
    let gz = 1;
    frameEl.addEventListener('gesturestart', (e) => { e.preventDefault(); gz = st.zoom; });
    frameEl.addEventListener('gesturechange', (e) => { e.preventDefault(); const [px, py] = local(e); zoomTo(gz * e.scale, px, py); });

    // ---- Keyboard ----
    frameEl.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 40 : 8;
      const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
      if (moves[e.key]) { pan(...moves[e.key]); }
      else if (e.key === '+' || e.key === '=') { zoomTo(st.zoom * 1.1); draw(true); }
      else if (e.key === '-' || e.key === '_') { zoomTo(st.zoom / 1.1); draw(true); }
      else if (e.key === '0') { reset(); }
      else return;
      e.preventDefault();
      e.stopPropagation();
    });
    slider.addEventListener('input', () => zoomTo(+slider.value));
    slider.addEventListener('keydown', (e) => e.stopPropagation());
    zoomIn.addEventListener('click', () => { zoomTo(st.zoom * 1.2); draw(true); });
    zoomOut.addEventListener('click', () => { zoomTo(st.zoom / 1.2); draw(true); });
    function reset() { Object.assign(st, { x: 0.5, y: 0.5, zoom: 1 }); draw(true); }
    resetBtn.addEventListener('click', reset);

    const body = h('div.cover-edit',
      frameEl,
      h('div.cover-edit-zoom', zoomOut, slider, zoomIn, resetBtn),
      h('p.muted.small.cover-edit-hint', 'Drag to move the photo. Zoom with the slider, the scroll wheel or a pinch.'),
      miniRow);

    openModal({
      title, size: 'cover-modal', body,
      actions: [
        { label: 'Cancel' },
        { label: 'Save', primary: true, onClick: async () => {
          const plain = same(st.x, 0.5) && same(st.y, 0.5) && same(st.zoom, 1);
          const coverFrame = plain ? null : { x: st.x, y: st.y, zoom: st.zoom, photoId: album.cover.id };
          try {
            const r = await patch(`/api/albums/${album.id}`, { coverFrame });
            saved = r.album;
            toast('Cover saved');
          } catch (e) { toastError(e); return false; }
        } },
      ],
      onClose: () => resolve(saved),
    });
    draw();
    img.addEventListener('load', () => draw());
    setTimeout(() => frameEl.focus({ preventScroll: true }), 40);
  });
}
