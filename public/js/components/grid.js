// Justified photo grid with optional day grouping and multi-select.
import { h, icon, dayKey, dayLabel, duration } from '../ui.js';

const GAP = 4;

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
  constructor({ urls, grouped = true, selectable = true, showFavorites = true, onOpen, onSelect }) {
    Object.assign(this, { urls, grouped, selectable, showFavorites, onOpen, onSelect });
    this.photos = [];
    this.tiles = new Map();
    this.selected = new Set();
    this.anchor = null;
    this.width = 0;
    this.el = h('div.pgrid');
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.ro = new ResizeObserver(() => {
      const w = this.el.clientWidth;
      if (w && Math.abs(w - this.width) > 1) { cancelAnimationFrame(this.raf); this.raf = requestAnimationFrame(() => this.render()); }
    });
    this.ro.observe(this.el);
  }

  destroy() { this.ro.disconnect(); }
  set(photos) { this.photos = photos; this.render(); }
  append(more) { this.photos.push(...more); this.render(); }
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
    this.tiles.delete(photo.id);
    this.render();
  }

  targetHeight(w) { return w < 560 ? 120 : w < 900 ? 170 : w < 1500 ? 220 : 250; }

  render() {
    const width = this.el.clientWidth;
    if (!width) return;
    this.width = width;
    const targetH = this.targetHeight(width);
    const groups = [];
    if (this.grouped) {
      let cur = null;
      for (const p of this.photos) {
        const k = dayKey(p.takenAt);
        if (!cur || cur.key !== k) { cur = { key: k, t: p.takenAt, items: [] }; groups.push(cur); }
        cur.items.push(p);
      }
    } else {
      groups.push({ key: 'all', items: this.photos });
    }
    const frag = document.createDocumentFragment();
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
      for (const { it, a } of row) {
        const t = this.tile(it);
        t.style.width = `${Math.floor(a * rh)}px`;
        t.style.height = `${Math.floor(rh)}px`;
        r.append(t);
      }
      sec.append(r);
    };
    const aspect = (p) => Math.min(4, Math.max(0.33, p.width / p.height || 1));
    const SHELF_GAP = 24;
    let shelf = null, used = 0;
    for (const g of groups) {
      const natural = g.items.reduce((s, p) => s + aspect(p) * targetH, 0) + GAP * (g.items.length - 1);
      // Small days share a row ("shelf") instead of each taking a full line.
      if (this.grouped && natural <= width) {
        const w = Math.max(natural, 150);
        if (!shelf || used + SHELF_GAP + w > width) { shelf = h('div.shelf'); frag.append(shelf); used = -SHELF_GAP; }
        used += SHELF_GAP + w;
        const sec = section(g);
        sec.style.width = `${Math.ceil(w)}px`;
        addRow(sec, g.items.map((it) => ({ it, a: aspect(it) })), targetH);
        shelf.append(sec);
        continue;
      }
      shelf = null;
      const sec = section(g);
      for (const { row, h: rh } of justify(g.items, width, targetH)) addRow(sec, row, rh);
      frag.append(sec);
    }
    this.el.replaceChildren(frag);
    this.el.classList.toggle('grid-selecting', this.selected.size > 0);
  }

  tile(p) {
    let t = this.tiles.get(p.id);
    if (!t) {
      const img = h('img', { alt: '', loading: 'lazy', decoding: 'async', draggable: false });
      img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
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
      const items = this.photos.filter((p) => dayKey(p.takenAt) === dayBtn.dataset.day);
      const all = items.every((p) => this.selected.has(p.id));
      for (const p of items) all ? this.selected.delete(p.id) : this.selected.add(p.id);
      this.refreshSelection();
      return;
    }
    const tile = e.target.closest('.tile');
    if (!tile) return;
    const idx = this.photos.findIndex((p) => p.id === tile.dataset.id);
    if (idx < 0) return;
    const viaCheck = !!e.target.closest('.check');
    if (this.selectable && (viaCheck || this.selected.size > 0)) {
      if (e.shiftKey && this.anchor != null) {
        const [a, b] = [Math.min(this.anchor, idx), Math.max(this.anchor, idx)];
        for (let i = a; i <= b; i++) this.selected.add(this.photos[i].id);
      } else {
        const id = this.photos[idx].id;
        this.selected.has(id) ? this.selected.delete(id) : this.selected.add(id);
        this.anchor = idx;
      }
      this.refreshSelection();
    } else {
      this.onOpen?.(idx);
    }
  }

  refreshSelection() {
    for (const [id, t] of this.tiles) {
      const sel = this.selected.has(id);
      t.classList.toggle('selected', sel);
      t.querySelector('.check')?.classList.toggle('on', sel);
    }
    for (const b of this.el.querySelectorAll('[data-day]')) {
      const items = this.photos.filter((p) => dayKey(p.takenAt) === b.dataset.day);
      b.classList.toggle('on', items.length > 0 && items.every((p) => this.selected.has(p.id)));
    }
    this.el.classList.toggle('grid-selecting', this.selected.size > 0);
    this.emitSelect();
  }
  emitSelect() { this.onSelect?.([...this.selected]); }
  clearSelection() { this.selected.clear(); this.anchor = null; this.refreshSelection(); }
  selectAll() { for (const p of this.photos) this.selected.add(p.id); this.refreshSelection(); }
}
