// Justified photo grid with optional day grouping and multi-select.
import { h, icon, dayKey, dayLabel, duration } from '../ui.js';
import { isScrolling } from '../scrolling.js';

// Spacing comes from the theme (--grid-gap, --shelf-gap, --grid-scale on <html>); read once per layout.
let GAP = 4;
function themeMetrics() {
  const cs = getComputedStyle(document.documentElement);
  const num = (k, d) => { const v = parseFloat(cs.getPropertyValue(k)); return Number.isFinite(v) ? v : d; };
  GAP = num('--grid-gap', 4);
  return { shelfGap: num('--shelf-gap', 24), scale: num('--grid-scale', 1) };
}

function justify(items, width, targetH) {
  const rows = [];
  let row = [], sumA = 0;
  for (const it of items) {
    const a = Math.min(4, Math.max(0.33, it.width / it.height || 1));
    row.push({ it, a });
    sumA += a;
    if (sumA * targetH + GAP * (row.length - 1) >= width) {
      rows.push({ row, h: (width - GAP * (row.length - 1)) / sumA });
      row = []; sumA = 0;
    }
  }
  if (row.length) rows.push({ row, h: Math.min(targetH * 1.1, (width - GAP * (row.length - 1)) / sumA) });
  return rows;
}

export class PhotoGrid {
  constructor({ urls, grouped = true, selectable = true, showFavorites = true, onOpen, onSelect, onReorder }) {
    Object.assign(this, { urls, grouped, selectable, showFavorites, onOpen, onSelect, onReorder });
    // Set reorderable = true to let people drag photos into a new order; onReorder(ids) gets it.
    this.reorderable = false;
    this.drag = null;
    this.photos = [];
    this.tiles = new Map();
    this.selected = new Set();
    this.anchor = null;
    this.width = 0;
    this.el = h('div.pgrid');
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('pointerdown', (e) => this.dragDown(e));
    // While a touch drag is on, stop the page from scrolling under the finger (and the long-press menu).
    this.el.addEventListener('touchmove', (e) => { if (this.drag?.active) e.preventDefault(); }, { passive: false });
    this.el.addEventListener('contextmenu', (e) => { if (this.drag) e.preventDefault(); });
    this.el.addEventListener('dragstart', (e) => { if (this.reorderable) e.preventDefault(); });
    this.ro = new ResizeObserver(() => {
      const w = this.el.clientWidth;
      if (w && Math.abs(w - this.width) > 1) { cancelAnimationFrame(this.raf); this.raf = requestAnimationFrame(() => this.render()); }
    });
    this.ro.observe(this.el);
    // A theme change can change the gaps and row height.
    this.onLook = () => { this.headH = this.shelfPad = null; if (this.el.isConnected) this.render(); };
    window.addEventListener('wp:look', this.onLook);
  }

  destroy() { this.dragEnd(false); this.ro.disconnect(); window.removeEventListener('wp:look', this.onLook); }
  set(photos) { this.photos = photos; this.render(); }
  /** Add photos at the end. Only the last block of the layout is redone, not the whole grid. */
  append(more) {
    if (!more.length) return;
    const L = this.layout;
    // Only extend a layout that still matches: same list, nothing changed since, same width and grouping.
    const fresh = L && L.photos === this.photos && L.count === this.photos.length && L.grouped === this.grouped && L.blocks.length;
    this.photos.push(...more);
    const w = this.el.clientWidth;
    if (!fresh || !w || Math.abs(w - this.width) > 1) return this.render();
    this.extend();
    L.count = this.photos.length;
  }
  remove(ids) {
    const s = new Set(ids);
    this.photos = this.photos.filter((p) => !s.has(p.id));
    for (const id of s) { this.tiles.delete(id); this.selected.delete(id); }
    this.render();
    this.emitSelect();
  }
  update(photo) {
    const i = this.photos.findIndex((p) => p.id === photo.id);
    if (i < 0) return;
    this.photos[i] = { ...this.photos[i], ...photo };
    this._idx = null; // its date may have changed
    this.tiles.delete(photo.id);
    this.render();
  }

  targetHeight(w) { return w < 560 ? 120 : w < 900 ? 170 : w < 1500 ? 220 : 250; }

  /** Lay out every photo from scratch (first load, resize, theme change, removals, reorder). */
  render() {
    this._idx = null; // the list may have been changed in place
    const width = this.el.clientWidth;
    if (!width) return;
    this.width = width;
    const { shelfGap, scale } = themeMetrics();
    this.layout = { width, targetH: Math.round(this.targetHeight(width) * scale), shelfGap, blocks: [], photos: this.photos, count: this.photos.length, grouped: this.grouped };
    const frag = document.createDocumentFragment();
    this.layout.headH = this.headH ?? 44;
    this.layout.shelfPad = this.shelfPad ?? 0;
    this.build(0, frag, null);
    this.el.replaceChildren(frag);
    // The theme sets the day header's height; measure it once for the size hints.
    if (this.headH == null && this.grouped) {
      const hd = this.el.querySelector('.day-head');
      if (hd?.offsetHeight) {
        this.headH = hd.offsetHeight;
        const sd = this.el.querySelector('.shelf > .day');
        this.shelfPad = sd ? parseFloat(getComputedStyle(sd).marginBottom) || 0 : 0;
        // Re-hint what this first layout estimated with the defaults.
        if (this.headH !== 44 || this.shelfPad) this.render();
      }
    }
    this.el.classList.toggle('grid-selecting', this.selected.size > 0 || !!this.alwaysSelect);
    this.el.classList.toggle('reorderable', this.reorderable);
  }

  /**
   * After append(): everything above the last block is final (a day only grows at the
   * end, and a shelf of small days only closes when the next day doesn't fit), so redo
   * just that block — or, without day groups, just the last (short) row — and add the rest.
   */
  extend() {
    const L = this.layout;
    const last = L.blocks[L.blocks.length - 1];
    if (!this.grouped) {
      if (last.lastRow) { last.lastRow.remove(); last.el._h -= last.lastRow._h; }
      this.build(last.lastRowStart ?? last.start, null, last);
      return;
    }
    L.blocks.pop();
    last.el.remove();
    const frag = document.createDocumentFragment();
    this.build(last.start, frag, null);
    this.el.append(frag);
  }

  /** Lay out photos[from…] into frag (new blocks), or into an existing ungrouped block. */
  build(from, frag, into) {
    const { width, targetH, shelfGap: SHELF_GAP, blocks } = this.layout;
    const items = this.photos;
    const groups = [];
    if (this.grouped) {
      let cur = null;
      for (let i = from; i < items.length; i++) {
        const p = items[i];
        const k = dayKey(p.takenAt);
        if (!cur || cur.key !== k) { cur = { key: k, t: p.takenAt, start: i, items: [] }; groups.push(cur); }
        cur.items.push(p);
      }
    } else {
      groups.push({ key: 'all', start: from, items: items.slice(from) });
    }
    const section = (g) => {
      const sec = h('section.day', { 'data-key': g.key });
      if (this.grouped) {
        const all = g.items.every((p) => this.selected.has(p.id));
        sec.append(h('div.day-head',
          this.selectable ? h('button.check', { class: all ? 'on' : '', 'data-day': g.key, title: 'Select day' }, icon('check')) : null,
          h('span', dayLabel(g.t)),
          g.items.length > 1 ? h('span.sub', `· ${g.items.length}`) : null));
      }
      return sec;
    };
    const addRow = (sec, row, rh) => {
      const r = h('div.jrow');
      r._h = Math.floor(rh) + GAP; // rows stack with a gap below each
      sec._h = (sec._h || 0) + r._h;
      for (const { it, a } of row) {
        const t = this.tile(it);
        t.style.width = `${Math.floor(a * rh)}px`;
        t.style.height = `${Math.floor(rh)}px`;
        r.append(t);
      }
      sec.append(r);
      return r;
    };
    const aspect = (p) => Math.min(4, Math.max(0.33, p.width / p.height || 1));
    // Off-screen days aren't laid out or painted (content-visibility in the CSS). Their real
    // height stands in for them, so the page doesn't jump as they scroll into view.
    const headH = this.grouped ? this.layout.headH : 0;
    const sizeHint = (el, px, tallest = false) => {
      const v = tallest ? Math.max(el._hint || 0, Math.ceil(px)) : Math.ceil(px);
      el._hint = v; el.style.containIntrinsicSize = `auto ${v}px`;
    };
    let shelf = null, used = 0;
    for (const g of groups) {
      const natural = g.items.reduce((s, p) => s + aspect(p) * targetH, 0) + GAP * (g.items.length - 1);
      // Small days share a row ("shelf") instead of each taking a full line.
      if (this.grouped && natural <= width) {
        const w = Math.max(natural, 150);
        if (!shelf || used + SHELF_GAP + w > width) {
          shelf = h('div.shelf'); frag.append(shelf); used = -SHELF_GAP;
          blocks.push({ el: shelf, start: g.start });
        }
        used += SHELF_GAP + w;
        const sec = section(g);
        sec.style.width = `${Math.ceil(w)}px`;
        addRow(sec, g.items.map((it) => ({ it, a: aspect(it) })), targetH);
        shelf.append(sec);
        sizeHint(shelf, headH + sec._h + this.layout.shelfPad, true); // a shelf is as tall as its tallest day
        continue;
      }
      shelf = null;
      const block = into || { el: section(g), start: g.start };
      let at = g.start;
      for (const { row, h: rh } of justify(g.items, width, targetH)) {
        block.lastRow = addRow(block.el, row, rh);
        block.lastRowStart = at;
        at += row.length;
      }
      // The last row's gap merges into the section's own bottom margin.
      sizeHint(block.el, (this.grouped ? headH : 0) + block.el._h - GAP);
      if (!into) { frag.append(block.el); blocks.push(block); }
    }
  }

  tile(p) {
    let t = this.tiles.get(p.id);
    if (!t) {
      const img = h('img', { alt: '', loading: 'lazy', decoding: 'async' });
      img.draggable = false; // h() leaves out false attributes; a native image drag would end a reorder drag
      // Fade in, except while scrolling: dozens of photos arrive at once then, and the fades
      // compete with the scroll for frames.
      img.addEventListener('load', () => { if (isScrolling()) img.classList.add('instant'); img.classList.add('loaded'); }, { once: true });
      img.src = this.urls.img(p, 'thumb');
      t = h('div.tile', { 'data-id': p.id },
        img,
        this.selectable ? h('button.check', { title: 'Select' }, icon('check')) : null,
        h('div.badges', this.showFavorites && p.favorite ? icon('heart', 'fav') : null,
          p.likes ? h('span.bcount', icon('like'), p.likes) : null,
          p.comments ? h('span.bcount', icon('comment'), p.comments) : null),
        p.type === 'video' ? h('div.vbadge', duration(p.duration), icon('play')) : p.live ? h('div.vbadge.live', { title: 'Live Photo' }, icon('live')) : null);
      this.tiles.set(p.id, t);
    }
    const sel = this.selected.has(p.id);
    t.classList.toggle('selected', sel);
    t.querySelector('.check')?.classList.toggle('on', sel);
    return t;
  }

  onClick(e) {
    const dayBtn = e.target.closest('[data-day]');
    if (dayBtn) {
      const items = this.dayItems(dayBtn.dataset.day);
      const all = items.every((p) => this.selected.has(p.id));
      for (const p of items) all ? this.selected.delete(p.id) : this.selected.add(p.id);
      this.refreshSelection(items.map((p) => p.id));
      return;
    }
    const tile = e.target.closest('.tile');
    if (!tile) return;
    const idx = this.indexOf(tile.dataset.id);
    if (idx < 0) return;
    const viaCheck = !!e.target.closest('.check');
    if (this.selectable && (viaCheck || this.selected.size > 0 || this.alwaysSelect)) {
      const changed = [];
      if (e.shiftKey && this.anchor != null && this.anchor < this.photos.length) {
        const [a, b] = [Math.min(this.anchor, idx), Math.max(this.anchor, idx)];
        for (let i = a; i <= b; i++) { this.selected.add(this.photos[i].id); changed.push(this.photos[i].id); }
      } else {
        const id = this.photos[idx].id;
        this.selected.has(id) ? this.selected.delete(id) : this.selected.add(id);
        this.anchor = idx;
        changed.push(id);
      }
      this.refreshSelection(changed);
    } else {
      this.onOpen?.(idx);
    }
  }

  /**
   * Where each photo is and which day it's in, kept up to date as photos are appended
   * (rebuilt when the list is replaced). Clicks look things up here instead of scanning
   * every photo, which froze big grids for seconds per click.
   */
  index() {
    let x = this._idx;
    if (!x || x.photos !== this.photos || x.count > this.photos.length) {
      x = this._idx = { photos: this.photos, count: 0, pos: new Map(), dayOf: new Map(), days: new Map() };
    }
    for (let i = x.count; i < this.photos.length; i++) {
      const p = this.photos[i];
      const k = dayKey(p.takenAt);
      x.pos.set(p.id, i);
      x.dayOf.set(p.id, k);
      let d = x.days.get(k);
      if (!d) x.days.set(k, d = []);
      d.push(p);
    }
    x.count = this.photos.length;
    return x;
  }
  indexOf(id) {
    const i = this.index().pos.get(id);
    return i != null && this.photos[i]?.id === id ? i : this.photos.findIndex((p) => p.id === id);
  }
  dayItems(key) { return this.index().days.get(key) || []; }

  /** Show the selection. ids: only these photos changed (fast); leave it out to redo every tile. */
  refreshSelection(ids) {
    const mark = (id) => {
      const t = this.tiles.get(id);
      if (!t) return;
      const sel = this.selected.has(id);
      t.classList.toggle('selected', sel);
      t.querySelector('.check')?.classList.toggle('on', sel);
    };
    let days = null;
    if (ids) {
      const { dayOf } = this.index();
      days = new Set();
      for (const id of ids) { mark(id); const k = dayOf.get(id); if (k) days.add(k); }
    } else {
      for (const id of this.tiles.keys()) mark(id);
    }
    if (this.grouped) {
      const btns = days ? [...days].flatMap((k) => [...this.el.querySelectorAll(`[data-day="${k}"]`)]) : this.el.querySelectorAll('[data-day]');
      for (const b of btns) {
        const items = this.dayItems(b.dataset.day);
        b.classList.toggle('on', items.length > 0 && items.every((p) => this.selected.has(p.id)));
      }
    }
    this.el.classList.toggle('grid-selecting', this.selected.size > 0 || !!this.alwaysSelect);
    this.emitSelect();
  }
  emitSelect() { this.onSelect?.([...this.selected]); }
  clearSelection() { this.selected.clear(); this.anchor = null; this.refreshSelection(); }
  selectAll() { for (const p of this.photos) this.selected.add(p.id); this.refreshSelection(); }

  // ---- Rearranging: drag with a mouse, or touch-and-hold then drag. Selected photos move together. ----

  /** Put ids (in their current order) before the photo beforeId, or at the end when it's null. */
  moveTo(ids, beforeId) {
    const s = new Set(ids);
    const moving = this.photos.filter((p) => s.has(p.id));
    if (!moving.length) return;
    const rest = this.photos.filter((p) => !s.has(p.id));
    let i = beforeId == null ? rest.length : rest.findIndex((p) => p.id === beforeId);
    if (i < 0) i = rest.length;
    const next = [...rest.slice(0, i), ...moving, ...rest.slice(i)];
    if (next.every((p, k) => p === this.photos[k])) return;
    this.photos = next;
    this.render();
    this.onReorder?.(next.map((p) => p.id));
  }

  dragDown(e) {
    if (!this.reorderable || this.drag || (e.pointerType === 'mouse' && e.button !== 0) || e.target.closest('.check')) return;
    const tile = e.target.closest('.tile');
    if (!tile) return;
    const id = tile.dataset.id;
    const d = this.drag = { id, tile, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, touch: e.pointerType !== 'mouse', active: false, pointerId: e.pointerId };
    d.onMove = (ev) => this.dragMove(ev);
    d.onUp = (ev) => { if (ev.pointerId === d.pointerId) this.dragEnd(ev.type === 'pointerup'); };
    d.onKey = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); this.dragEnd(false); } };
    window.addEventListener('pointermove', d.onMove);
    window.addEventListener('pointerup', d.onUp);
    window.addEventListener('pointercancel', d.onUp);
    window.addEventListener('keydown', d.onKey, true);
    // Touch: hold still briefly first, so a normal swipe still scrolls.
    if (d.touch) d.timer = setTimeout(() => this.dragStart(), 350);
  }

  dragStart() {
    const d = this.drag;
    if (!d || d.active) return;
    d.active = true;
    d.ids = this.selected.has(d.id) ? this.photos.filter((p) => this.selected.has(p.id)).map((p) => p.id) : [d.id];
    for (const id of d.ids) this.tiles.get(id)?.classList.add('dragging');
    const r = d.tile.getBoundingClientRect();
    const scale = Math.min(1, 140 / Math.max(r.width, r.height));
    d.ghost = h('div.drag-ghost', { style: { width: `${r.width * scale}px`, height: `${r.height * scale}px` } },
      h('img', { src: d.tile.querySelector('img')?.src || '', alt: '' }),
      d.ids.length > 1 ? h('span.drag-count', d.ids.length) : null);
    d.line = h('div.drop-line.hidden');
    document.body.append(d.ghost, d.line);
    document.body.classList.add('dragging-photos');
    d.scroller = scrollParent(this.el);
    navigator.vibrate?.(15);
    this.dragPlace();
    const tick = () => {
      if (this.drag !== d) return;
      const sr = d.scroller === document.scrollingElement ? { top: 0, bottom: innerHeight } : d.scroller.getBoundingClientRect();
      const edge = 70;
      const v = d.y < sr.top + edge ? -(sr.top + edge - d.y) : d.y > sr.bottom - edge ? d.y - (sr.bottom - edge) : 0;
      if (v) { d.scroller.scrollTop += Math.max(-24, Math.min(24, v / 3)); this.dragPlace(); }
      d.raf = requestAnimationFrame(tick);
    };
    d.raf = requestAnimationFrame(tick);
  }

  dragMove(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.pointerId) return;
    d.x = e.clientX; d.y = e.clientY;
    if (!d.active) {
      const far = Math.hypot(d.x - d.x0, d.y - d.y0) > (d.touch ? 10 : 6);
      if (!far) return;
      if (d.touch) return this.dragEnd(false); // moved before the hold: it's a scroll
      this.dragStart();
    }
    e.preventDefault();
    this.dragPlace();
  }

  /** Move the ghost under the pointer and work out where the photos would land. */
  dragPlace() {
    const d = this.drag;
    d.ghost.style.transform = `translate(${d.x + 8}px, ${d.y + 8}px)`;
    const tiles = [...this.el.querySelectorAll('.tile')];
    let target = document.elementFromPoint(d.x, d.y)?.closest?.('.tile');
    if (target && !this.el.contains(target)) target = null;
    if (!target) {
      // In a gap or beside a row: the nearest tile in the row under the pointer.
      let best = null, bd = Infinity;
      for (const t of tiles) {
        const r = t.getBoundingClientRect();
        if (d.y < r.top - 4 || d.y > r.bottom + 4) continue;
        const dist = d.x < r.left ? r.left - d.x : d.x > r.right ? d.x - r.right : 0;
        if (dist < bd) { bd = dist; best = t; }
      }
      target = best;
    }
    if (!target) {
      // Above or below the photos.
      const last = tiles[tiles.length - 1], first = tiles[0];
      if (last && d.y > last.getBoundingClientRect().bottom) target = last;
      else if (first && d.y < first.getBoundingClientRect().top) target = first;
    }
    if (!target) { d.before = undefined; d.line.classList.add('hidden'); return; }
    const r = target.getBoundingClientRect();
    const after = d.x > r.left + r.width / 2;
    const idx = this.photos.findIndex((p) => p.id === target.dataset.id);
    const moving = new Set(d.ids);
    // The first photo after the drop point that isn't itself moving (null = the end).
    let before = null;
    for (let i = after ? idx + 1 : idx; i < this.photos.length; i++) if (!moving.has(this.photos[i].id)) { before = this.photos[i].id; break; }
    d.before = before;
    Object.assign(d.line.style, { left: `${(after ? r.right : r.left) - 2}px`, top: `${r.top}px`, height: `${r.height}px` });
    d.line.classList.remove('hidden');
  }

  dragEnd(drop) {
    const d = this.drag;
    if (!d) return;
    this.drag = null;
    clearTimeout(d.timer);
    cancelAnimationFrame(d.raf);
    window.removeEventListener('pointermove', d.onMove);
    window.removeEventListener('pointerup', d.onUp);
    window.removeEventListener('pointercancel', d.onUp);
    window.removeEventListener('keydown', d.onKey, true);
    if (!d.active) return;
    d.ghost.remove(); d.line.remove();
    document.body.classList.remove('dragging-photos');
    for (const id of d.ids) this.tiles.get(id)?.classList.remove('dragging');
    // The click that ends a drag shouldn't open or select the photo.
    const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
    window.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener('click', swallow, true), 300);
    if (drop && d.before !== undefined) this.moveTo(d.ids, d.before);
  }
}

function scrollParent(el) {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return document.scrollingElement;
}
