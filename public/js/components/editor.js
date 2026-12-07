// Non-destructive photo editor: crop/rotate/flip, adjustments and filters.
// Preview uses the same colour math as the server (edits-math.js).
import { h, icon, toast, toastError, confirmDialog } from '../ui.js';
import { put, get } from '../api.js';
import { normalizeEdits, colorOps, svgMatrixValues, FILTERS, DEFAULT_EDITS } from '../edits-math.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
function ensureFilter(id) {
  let defs = document.getElementById('wp-filters');
  if (!defs) {
    defs = document.createElementNS(SVG_NS, 'svg');
    defs.id = 'wp-filters';
    defs.setAttribute('width', '0'); defs.setAttribute('height', '0');
    defs.style.position = 'absolute';
    document.body.append(defs);
  }
  let f = document.getElementById(id);
  if (!f) {
    f = document.createElementNS(SVG_NS, 'filter');
    f.id = id;
    f.setAttribute('color-interpolation-filters', 'sRGB');
    const m = document.createElementNS(SVG_NS, 'feColorMatrix');
    m.setAttribute('type', 'matrix');
    f.append(m);
    defs.append(f);
  }
  return f.firstChild;
}

const ASPECTS = [['free', 'Free'], ['orig', 'Original'], ['1', 'Square'], ['1.3333', '4:3'], ['1.5', '3:2'], ['1.7778', '16:9']];

export function openEditor(photo, { onSaved, onClose }) {
  const initial = normalizeEdits(photo.edits || {});
  let e = structuredClone(initial);
  let tab = 'adjust';
  let aspect = 'free';
  const base = new Image();
  const rot = document.createElement('canvas');
  const canvas = h('canvas');
  const cropBox = h('div.crop-box.hidden', ['nw', 'ne', 'sw', 'se'].map((d) => h(`div.handle.${d}`, { 'data-h': d })));
  const wrap = h('div.canvas-wrap', canvas, cropBox);
  const panel = h('div.panel');
  const saveBtn = h('button.btn.primary', { onClick: () => save() }, 'Save');
  const root = h('div.editor',
    h('div.ebar',
      h('button.icon-btn', { title: 'Cancel', onClick: () => cancel() }, icon('x')),
      h('div', { style: { fontWeight: 650 } }, 'Edit photo'),
      h('div.muted.small', { style: { marginLeft: '6px' } }, photo.filename),
      h('div.spacer'),
      h('button.btn', { onClick: () => { e = structuredClone(DEFAULT_EDITS); aspect = 'free'; redrawAll(); } }, icon('restore'), 'Reset'),
      saveBtn),
    wrap, panel);
  document.body.append(root);
  const previewMatrix = ensureFilter('wp-edit');
  canvas.style.filter = 'url(#wp-edit)';

  const dirty = () => JSON.stringify(normalizeEdits(e)) !== JSON.stringify(initial);

  // --- rendering ---
  function buildRot() {
    const w = base.naturalWidth, hh = base.naturalHeight;
    const swap = e.rotate % 180 !== 0;
    rot.width = swap ? hh : w;
    rot.height = swap ? w : hh;
    const c = rot.getContext('2d');
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, rot.width, rot.height);
    c.translate(rot.width / 2, rot.height / 2);
    c.scale(e.flipH ? -1 : 1, e.flipV ? -1 : 1);
    c.rotate((e.rotate * Math.PI) / 180);
    c.drawImage(base, -w / 2, -hh / 2);
  }

  function draw() {
    if (!base.naturalWidth) return;
    const showCrop = tab === 'crop';
    const crop = !showCrop && e.crop ? e.crop : { x: 0, y: 0, w: 1, h: 1 };
    const sw = crop.w * rot.width, sh = crop.h * rot.height;
    const maxW = wrap.clientWidth - 64, maxH = wrap.clientHeight - 64;
    const k = Math.min(maxW / sw, maxH / sh, 2);
    const dpr = Math.min(2, devicePixelRatio || 1);
    canvas.width = Math.round(sw * Math.min(1, k * dpr));
    canvas.height = Math.round(sh * Math.min(1, k * dpr));
    canvas.style.width = `${Math.round(sw * k)}px`;
    canvas.style.height = `${Math.round(sh * k)}px`;
    canvas.getContext('2d').drawImage(rot, crop.x * rot.width, crop.y * rot.height, sw, sh, 0, 0, canvas.width, canvas.height);
    previewMatrix.setAttribute('values', svgMatrixValues(colorOps(normalizeEdits(e))));
    cropBox.classList.toggle('hidden', !showCrop);
    if (showCrop) requestAnimationFrame(placeCropBox);
  }

  function canvasRect() {
    const c = canvas.getBoundingClientRect(), w = wrap.getBoundingClientRect();
    return { left: c.left - w.left, top: c.top - w.top, width: c.width, height: c.height };
  }
  function placeCropBox() {
    const r = canvasRect();
    const c = e.crop || { x: 0, y: 0, w: 1, h: 1 };
    Object.assign(cropBox.style, { left: `${r.left + c.x * r.width}px`, top: `${r.top + c.y * r.height}px`, width: `${c.w * r.width}px`, height: `${c.h * r.height}px` });
  }

  function aspectValue() {
    if (aspect === 'free') return null;
    if (aspect === 'orig') return rot.width / rot.height;
    const a = +aspect;
    return rot.width >= rot.height ? a : 1 / a; // follow image orientation
  }
  function applyAspect() {
    const a = aspectValue();
    if (!a) return;
    const imgA = rot.width / rot.height;
    let w = 1, hh = 1;
    if (a > imgA) hh = imgA / a; else w = a / imgA;
    e.crop = { x: (1 - w) / 2, y: (1 - hh) / 2, w, h: hh };
  }

  // --- crop interaction ---
  let dragState = null;
  cropBox.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    cropBox.setPointerCapture(ev.pointerId);
    dragState = { mode: ev.target.dataset.h || 'move', x: ev.clientX, y: ev.clientY, start: { ...(e.crop || { x: 0, y: 0, w: 1, h: 1 }) }, r: canvasRect() };
  });
  cropBox.addEventListener('pointermove', (ev) => {
    if (!dragState) return;
    const { mode, start, r } = dragState;
    const dx = (ev.clientX - dragState.x) / r.width, dy = (ev.clientY - dragState.y) / r.height;
    let { x, y, w, h: hh } = start;
    const MIN = 0.05;
    if (mode === 'move') {
      x = Math.min(1 - w, Math.max(0, x + dx));
      y = Math.min(1 - hh, Math.max(0, y + dy));
    } else {
      if (mode.includes('w')) { const nx = Math.min(x + w - MIN, Math.max(0, x + dx)); w += x - nx; x = nx; }
      if (mode.includes('e')) w = Math.min(1 - x, Math.max(MIN, w + dx));
      if (mode.includes('n')) { const ny = Math.min(y + hh - MIN, Math.max(0, y + dy)); hh += y - ny; y = ny; }
      if (mode.includes('s')) hh = Math.min(1 - y, Math.max(MIN, hh + dy));
      const a = aspectValue();
      if (a) {
        const ratio = rot.width / rot.height; // normalised → pixel aspect
        let nh = (w * ratio) / a;
        if (mode.includes('n')) { if (y + hh - nh < 0) { nh = y + hh; w = (nh * a) / ratio; } y = y + hh - nh; }
        else if (y + nh > 1) { nh = 1 - y; w = (nh * a) / ratio; }
        if (mode.includes('w')) x = start.x + start.w - w;
        hh = nh;
      }
    }
    e.crop = { x, y, w, h: hh };
    placeCropBox();
  });
  cropBox.addEventListener('pointerup', () => { dragState = null; });

  // --- panel ---
  function slider(key, label) {
    const val = h('b', String(e[key]));
    const input = h('input', { type: 'range', min: -100, max: 100, value: e[key] });
    input.addEventListener('input', () => { e[key] = +input.value; val.textContent = input.value; draw(); });
    input.addEventListener('dblclick', () => { e[key] = 0; input.value = 0; val.textContent = '0'; draw(); });
    return h('div.slider', h('div.sl', h('span', label), val), input);
  }

  function filterThumb(name) {
    const c = h('canvas', { width: 120, height: 120 });
    const s = Math.min(base.naturalWidth, base.naturalHeight);
    c.getContext('2d').drawImage(base, (base.naturalWidth - s) / 2, (base.naturalHeight - s) / 2, s, s, 0, 0, 120, 120);
    const id = `wp-f-${name}`;
    ensureFilter(id).setAttribute('values', svgMatrixValues(colorOps(normalizeEdits({ filter: name }))));
    c.style.filter = `url(#${id})`;
    return c;
  }

  function drawPanel() {
    const tabs = h('div.tabs', [['adjust', 'sliders', 'Adjust'], ['filters', 'sparkles', 'Filters'], ['crop', 'crop', 'Crop']].map(([k, ic, label]) =>
      h('button', { class: tab === k ? 'on' : '', onClick: () => { tab = k; drawPanel(); draw(); } }, icon(ic), label)));
    let content;
    if (tab === 'adjust') {
      const autoBtn = h('button.btn.auto-btn', { onClick: async () => {
        autoBtn.disabled = true;
        try {
          const { adjustments: a } = await get(`/api/photos/${photo.id}/enhance`);
          Object.assign(e, { brightness: a.brightness, contrast: a.contrast, saturation: a.saturation, warmth: a.warmth });
          drawPanel(); draw();
          toast(a.brightness || a.contrast || a.saturation || a.warmth ? 'Auto-enhance applied — fine-tune below' : 'This photo already looks good');
        } catch (err) { toastError(err); autoBtn.disabled = false; }
      } }, icon('wand'), 'Auto-enhance');
      content = h('div', autoBtn, h('span.label', 'Light & colour'),
        slider('brightness', 'Brightness'), slider('contrast', 'Contrast'), slider('saturation', 'Saturation'), slider('warmth', 'Warmth'),
        h('p.muted.small', 'Double-click a slider to reset it.'));
    } else if (tab === 'filters') {
      content = h('div.filters', Object.entries(FILTERS).map(([k, f]) =>
        h('button', { class: e.filter === k ? 'on' : '', onClick: () => { e.filter = k; drawPanel(); draw(); } }, filterThumb(k), f.label)));
    } else {
      content = h('div',
        h('span.label', 'Rotate & flip'),
        h('div.tool-row',
          h('button.btn.sm', { onClick: () => { e.rotate = (e.rotate + 270) % 360; e.crop = null; buildRot(); applyAspect(); draw(); } }, icon('rotccw'), 'Left'),
          h('button.btn.sm', { onClick: () => { e.rotate = (e.rotate + 90) % 360; e.crop = null; buildRot(); applyAspect(); draw(); } }, icon('rotcw'), 'Right'),
          h('button.btn.sm', { onClick: () => { e.flipH = !e.flipH; if (e.crop) e.crop.x = 1 - e.crop.x - e.crop.w; buildRot(); draw(); } }, icon('fliph'), 'Flip H'),
          h('button.btn.sm', { onClick: () => { e.flipV = !e.flipV; if (e.crop) e.crop.y = 1 - e.crop.y - e.crop.h; buildRot(); draw(); } }, icon('flipv'), 'Flip V')),
        h('span.label', 'Aspect ratio'),
        h('div.tool-row', ASPECTS.map(([k, label]) => h('button.btn.sm', { class: aspect === k ? 'on' : '', onClick: () => { aspect = k; if (k === 'free') e.crop = e.crop || null; else applyAspect(); drawPanel(); draw(); } }, label))),
        h('div.tool-row', h('button.btn.sm', { onClick: () => { e.crop = null; aspect = 'free'; drawPanel(); draw(); } }, icon('x'), 'Clear crop')));
    }
    panel.replaceChildren(tabs, content);
  }

  function redrawAll() { buildRot(); drawPanel(); draw(); }

  async function save() {
    saveBtn.disabled = true;
    try {
      const r = await put(`/api/photos/${photo.id}/edits`, { edits: normalizeEdits(e) });
      toast('Saved — your original is untouched');
      onSaved?.(r.photo);
      close();
    } catch (err) { toastError(err); saveBtn.disabled = false; }
  }
  async function cancel() {
    if (dirty() && !(await confirmDialog({ title: 'Discard changes?', message: 'Your edits have not been saved.', confirmLabel: 'Discard', danger: true }))) return;
    close();
  }
  function onKey(ev) {
    if (document.querySelector('.overlay')) return;
    if (ev.key === 'Escape') { ev.stopPropagation(); cancel(); }
  }
  const ro = new ResizeObserver(() => draw());
  function close() {
    document.removeEventListener('keydown', onKey, true);
    ro.disconnect();
    root.remove();
    onClose?.();
  }
  document.addEventListener('keydown', onKey, true);

  panel.append(h('div.loading-more', h('div.spinner')));
  base.onload = () => { redrawAll(); ro.observe(wrap); };
  base.onerror = () => { toast('Could not load the photo for editing', { type: 'error' }); close(); };
  base.src = `/api/photos/${photo.id}/img/base?v=b`;
}
