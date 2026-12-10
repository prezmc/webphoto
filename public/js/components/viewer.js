// Full-screen photo viewer: navigation, zoom/pan, info panel, slideshow, actions.
import { h, icon, clear, longDate, timeOf, bytes, toast, toastError, popover, confirmDialog, downloadUrl, realDate, relTime, duration } from '../ui.js';
import { get as apiGet, del, canEdit } from '../api.js';
import { get, patch, post, put } from '../api.js';
import { exportDialog, addToAlbumDialog, tagSuggestions } from './dialogs.js';
import { openEditor } from './editor.js';

/**
 * opts: { photos, index, urls, mode: 'library'|'album'|'public'|'locked', allowDownload, albumId,
 *         onUpdate(photo), onRemove(ids), extraActions(photo) -> menu items }
 */
export function openViewer(opts) {
  const { photos, urls, mode = 'library' } = opts;
  let index = opts.index;
  let panel = localStorage.getItem('wp.info') === '1' ? 'info' : null; // 'info' | 'comments' | null
  const social = new Map();
  const details = new Map();
  let zoom = { s: 1, x: 0, y: 0 };
  let slideshow = null, idleTimer = null;

  const img = h('img', { alt: '', draggable: false });
  const video = h('video.hidden', { controls: true, playsInline: true, preload: 'metadata' });
  const vmsg = h('div.vmsg.hidden');
  const caption = h('div.vcaption.hidden');
  const liveVid = h('video.livevid.hidden', { muted: true, playsInline: true, preload: 'none' });
  const stage = h('div.stage', img, liveVid, video, vmsg, caption);
  const title = h('div.vtitle');
  const favBtn = h('button.icon-btn.fav', { title: 'Favorite (F)', onClick: () => toggleFav() }, icon('heart'));
  const editBtn = h('button.icon-btn', { title: 'Edit (E)', onClick: () => edit() }, icon('sliders'));
  const infoBtn = h('button.icon-btn', { title: 'Info (I)', onClick: () => setPanel(panel === 'info' ? null : 'info') }, icon('info'));
  const likeBtn = h('button.icon-btn.like', { title: 'Like', onClick: () => toggleLike() }, icon('like'), h('span.cnt'));
  const commentBtn = h('button.icon-btn', { title: 'Comments', onClick: () => setPanel(panel === 'comments' ? null : 'comments') }, icon('comment'), h('span.cnt'));
  const playBtn = h('button.icon-btn', { title: 'Slideshow', onClick: () => toggleSlideshow() }, icon('play'));
  const dlBtn = h('button.icon-btn', { title: 'Download', onClick: () => download() }, icon('download'));
  const shareBtn = h('button.icon-btn', { title: 'Add to album', onClick: () => addToAlbumDialog([cur().id]) }, icon('image_plus'));
  const delBtn = h('button.icon-btn', { title: 'Move to trash (Delete)', onClick: () => trash() }, icon('trash'));
  const moreBtn = h('button.icon-btn', { title: 'More', onClick: () => more() }, icon('more'));
  const zoomBtn = h('button.icon-btn', { title: 'Zoom', onClick: () => setZoom(zoom.s > 1 ? 1 : 2.5) }, icon('zoom'));
  const liveBtn = h('button.icon-btn.livebtn.hidden', { title: 'Play Live Photo (hover or hold)', onClick: () => playLive() }, icon('live'), h('span', 'LIVE'));
  liveBtn.addEventListener('mouseenter', () => playLive());
  const bar = h('div.vbar',
    h('button.icon-btn', { title: 'Close (Esc)', onClick: () => close() }, icon('back')),
    title, h('div.spacer'),
    liveBtn, zoomBtn, playBtn, likeBtn, commentBtn, infoBtn, shareBtn, favBtn, editBtn, dlBtn, delBtn, moreBtn);
  const prev = h('button.icon-btn.nav.prev', { onClick: () => go(-1) }, icon('left'));
  const next = h('button.icon-btn.nav.next', { onClick: () => go(1) }, icon('right'));
  stage.append(bar, prev, next);
  const info = h('aside.info');
  const root = h('div.viewer', stage, info);
  document.body.append(root);
  document.body.style.overflow = 'hidden';

  const cur = () => photos[index];
  const isOwner = (p) => mode !== 'public' && (details.get(p.id)?.isOwner ?? (opts.userId == null || canEdit(p.ownerId, opts.userId)));
  const isVideo = (p) => p.type === 'video';
  const albumMode = () => mode === 'album' && !!opts.albumId;
  function setPanel(v) {
    panel = v;
    if (v !== 'comments') localStorage.setItem('wp.info', v === 'info' ? '1' : '0');
    drawInfo();
  }

  /** The photo's caption, over the bottom of the photo (hidden while zoomed). */
  // Caption overlay: the caption in a serif, with a quiet date · place line beneath.
  const capDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  let captionFor = null;
  function updateCaption() {
    const p = cur();
    const text = (p?.description || '').trim();
    const changed = captionFor !== p?.id;
    captionFor = p?.id;
    caption.classList.toggle('hidden', !text || zoom.s > 1);
    caption.classList.toggle('over-video', !!p && isVideo(p));
    if (!text) return;
    const meta = h('div.vc-meta', p.takenAt ? h('span', capDate.format(new Date(p.takenAt))) : null);
    caption.replaceChildren(h('div.vc-text', { class: text.length > 160 ? 'long' : '' }, text), meta);
    caption.classList.toggle('only-text', !p.takenAt);
    if (changed) { caption.classList.remove('enter'); void caption.offsetWidth; caption.classList.add('enter'); }
    // The place name comes with the photo's details (only when the viewer may see it).
    loadDetails(p).then((d) => {
      if (cur() !== p || !d?.place || !meta.isConnected) return;
      const parts = d.place.split(', ');
      meta.append(h('span', parts.length > 2 ? `${parts[0]}, ${parts.at(-1)}` : d.place));
      caption.classList.remove('only-text');
    }).catch(() => {});
  }

  // ---- Live Photos: play the motion clip over the still, once on open and on request.
  let liveCompat = false;
  function stopLive() {
    liveVid.pause();
    liveVid.classList.add('hidden');
  }
  function playLive() {
    const p = cur();
    if (!p?.live || isVideo(p) || zoom.s > 1) return;
    const src = urls.live(p, liveCompat);
    if (liveVid.dataset.src !== src) { liveVid.dataset.src = src; liveVid.src = src; }
    liveVid.muted = true;
    liveVid.currentTime = 0;
    liveVid.onplaying = () => { if (cur() === p) liveVid.classList.remove('hidden'); };
    liveVid.onended = () => liveVid.classList.add('hidden');
    // Clips the browser can't play (HEVC on most non-Apple devices) are converted by the server.
    liveVid.onerror = () => { if (!liveCompat) { liveCompat = true; playLive(); } };
    liveVid.play().catch(() => {});
  }
  // Press and hold the photo to replay (touch screens).
  let holdTimer = null;
  img.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'mouse' && cur()?.live) holdTimer = setTimeout(playLive, 350); });
  for (const ev of ['pointerup', 'pointercancel', 'pointermove']) img.addEventListener(ev, () => clearTimeout(holdTimer));

  let pendingCaption = null; // saves a caption that was typed but not saved yet
  const flushCaption = () => { const f = pendingCaption; pendingCaption = null; f?.(); };

  function show() {
    flushCaption();
    const p = cur();
    if (!p) return close();
    resetZoom();
    stopVideo();
    stopLive();
    liveCompat = false;
    liveVid.removeAttribute('src'); delete liveVid.dataset.src;
    title.textContent = p.filename || '';
    try { opts.onShow?.(p); } catch {}
    // Progressive: thumbnail first (already cached), then the preview.
    img.style.opacity = '1';
    img.classList.remove('hidden');
    img.src = urls.img(p, 'thumb');
    const full = new Image();
    full.onload = () => { if (cur() === p) img.src = full.src; };
    full.src = urls.img(p, 'preview');
    if (isVideo(p)) playVideo(p);
    for (const d of [1, -1]) { const n = photos[index + d]; if (n) new Image().src = urls.img(n, 'preview'); }
    prev.classList.toggle('hidden', index === 0);
    next.classList.toggle('hidden', index >= photos.length - 1);
    const owner = isOwner(p);
    favBtn.classList.toggle('active', !!p.favorite);
    for (const b of [favBtn, editBtn, delBtn, shareBtn]) b.classList.toggle('hidden', !owner);
    if (mode === 'locked') { favBtn.classList.add('hidden'); shareBtn.classList.add('hidden'); }
    editBtn.classList.toggle('hidden', !owner || isVideo(p));
    zoomBtn.classList.toggle('hidden', isVideo(p));
    likeBtn.classList.toggle('hidden', !albumMode());
    commentBtn.classList.toggle('hidden', !albumMode());
    if (albumMode()) refreshSocialButtons(p);
    moreBtn.classList.toggle('hidden', mode === 'public');
    dlBtn.classList.toggle('hidden', mode === 'public' && !opts.allowDownload);
    liveBtn.classList.toggle('hidden', !p.live || isVideo(p));
    if (p.live && !isVideo(p)) setTimeout(() => { if (cur() === p) playLive(); }, 400);
    updateCaption();
    drawInfo();
  }

  // ---- video ----
  let videoPoll = null;
  function stopVideo() {
    clearTimeout(videoPoll);
    video.pause();
    video.removeAttribute('src');
    video.load();
    video.classList.add('hidden');
    vmsg.classList.add('hidden');
  }
  const hevcOk = () => !!(video.canPlayType('video/mp4; codecs="hvc1.1.6.L93.B0"') || video.canPlayType('video/mp4; codecs="hev1.1.6.L93.B0"'));
  async function playVideo(p, forceCompat = false) {
    let compat = forceCompat;
    try {
      const d = await loadDetails(p);
      if (cur() !== p) return;
      if (!d.webPlayable || (d.videoCodec === 'hevc' && !hevcOk())) compat = true;
    } catch {}
    const url = urls.video(p, compat);
    const start = () => {
      if (cur() !== p) return;
      img.classList.add('hidden');
      vmsg.classList.add('hidden');
      video.poster = urls.img(p, 'preview');
      video.src = url;
      video.classList.remove('hidden');
      video.play().catch(() => {});
    };
    if (!compat) {
      video.onerror = () => { if (cur() === p && !forceCompat) playVideo(p, true); };
      return start();
    }
    video.onerror = () => { vmsg.textContent = 'This video cannot be played in the browser. Download it instead.'; vmsg.classList.remove('hidden'); };
    // The server converts the video on first play; poll until the file is ready.
    const check = async () => {
      if (cur() !== p) return;
      try {
        const r = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: 'same-origin' });
        if (r.status === 202) {
          const j = await r.json().catch(() => ({}));
          if (j.status === 'failed') { vmsg.textContent = j.error || 'Could not convert this video'; vmsg.classList.remove('hidden'); return; }
          vmsg.replaceChildren(h('div.spinner'), h('div', 'Preparing video for playback…'));
          vmsg.classList.remove('hidden');
          videoPoll = setTimeout(check, 2000);
          return;
        }
        start();
      } catch { videoPoll = setTimeout(check, 4000); }
    };
    check();
  }

  // ---- likes & comments (album mode) ----
  async function loadSocial(p, force) {
    if (!force && social.has(p.id)) return social.get(p.id);
    const s2 = await apiGet(`/api/albums/${opts.albumId}/photos/${p.id}/social`);
    social.set(p.id, s2);
    return s2;
  }
  function setCount(btn, n) { btn.querySelector('.cnt').textContent = n ? String(n) : ''; }
  async function refreshSocialButtons(p) {
    setCount(likeBtn, p.likes || 0); setCount(commentBtn, p.comments || 0);
    likeBtn.classList.toggle('active', !!p.liked);
    try {
      const s2 = await loadSocial(p);
      if (cur() !== p) return;
      p.likes = s2.likes.length; p.liked = s2.liked; p.comments = s2.comments.length;
      setCount(likeBtn, p.likes); setCount(commentBtn, p.comments);
      likeBtn.classList.toggle('active', p.liked);
      likeBtn.title = s2.likes.length ? `Liked by ${s2.likes.map((l) => l.userName).join(', ')}` : 'Like';
    } catch {}
  }
  async function toggleLike() {
    const p = cur();
    try {
      const r = await post(`/api/albums/${opts.albumId}/photos/${p.id}/like`, { liked: !p.liked });
      p.liked = r.liked; p.likes = r.count;
      social.delete(p.id);
      refreshSocialButtons(p);
      opts.onUpdate?.(p);
    } catch (e) { toastError(e); }
  }
  async function drawComments(p) {
    clear(info).append(h('div.loading-more', h('div.spinner')));
    let s2;
    try { s2 = await loadSocial(p, true); } catch (e) { clear(info).append(h('p.muted', e.message)); return; }
    if (cur() !== p || panel !== 'comments') return;
    const input = h('textarea.input.comment-input', { placeholder: 'Add a comment…', rows: 2 });
    const send = async () => {
      const body = input.value.trim();
      if (!body) return;
      try {
        await post(`/api/albums/${opts.albumId}/comments`, { photoId: p.id, body });
        p.comments = (p.comments || 0) + 1;
        opts.onUpdate?.(p);
        drawComments(p); refreshSocialButtons(p);
      } catch (e) { toastError(e); }
    };
    input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
    clear(info).append(
      h('h3', h('span.grow', 'Comments'), h('button.icon-btn', { onClick: () => setPanel(null) }, icon('x'))),
      s2.likes.length ? h('div.likes-line', icon('like'), s2.likes.map((l) => l.userName).join(', ')) : null,
      s2.comments.length ? h('div.comments', s2.comments.map((c) => h('div.comment',
        h('div.avatar.sm', c.userName.split(/\s+/).map((x) => x[0]).slice(0, 2).join('').toUpperCase()),
        h('div.grow', h('div.chead', h('b', c.userName), h('span.muted.small', relTime(c.createdAt))), h('div.cbody', c.body)),
        (c.userId === opts.userId || s2.canModerate) ? h('button.icon-btn.sm', { title: 'Delete', onClick: async () => {
          try { await del(`/api/albums/${opts.albumId}/comments/${c.id}`); p.comments = Math.max(0, (p.comments || 1) - 1); opts.onUpdate?.(p); drawComments(p); refreshSocialButtons(p); } catch (e) { toastError(e); }
        } }, icon('x')) : null))) : h('p.muted', 'No comments yet. Start the conversation.'),
      h('div.comment-box', input, h('button.btn.primary.sm', { onClick: send }, icon('send'), 'Post')));
    setTimeout(() => input.focus(), 30);
  }

  async function loadDetails(p) {
    if (details.has(p.id)) return details.get(p.id);
    const d = (await get(urls.details(p))).photo;
    details.set(p.id, d);
    return d;
  }

  async function drawInfo() {
    infoBtn.classList.toggle('active', panel === 'info');
    commentBtn.classList.toggle('on', panel === 'comments');
    flushCaption();
    if (panel === 'comments' && !albumMode()) panel = null;
    info.classList.toggle('hidden', !panel);
    if (!panel) return;
    const p = cur();
    if (panel === 'comments') return drawComments(p);
    clear(info).append(h('div.loading-more', h('div.spinner')));
    let d;
    try { d = await loadDetails(p); } catch (e) { clear(info).append(h('p.muted', e.message)); return; }
    if (cur() !== p) return;
    const owner = d.isOwner && mode !== 'public';
    const rows = [];
    const row = (ic, t, s) => rows.push(h('div.irow', icon(ic), h('div', h('div.t', t), s ? h('div.s', s) : null)));
    if (d.takenAt) row('calendar', longDate(d.takenAt), timeOf(d.takenAt));
    row(d.type === 'video' ? 'video' : 'image', d.filename || (d.type === 'video' ? 'Video' : 'Photo'), [`${d.width} × ${d.height}`, d.type === 'video' ? duration(d.duration) : `${((d.width * d.height) / 1e6).toFixed(1)} MP`, bytes(d.size), d.videoCodec ? d.videoCodec.toUpperCase() : null, d.edited ? 'Edited' : null].filter(Boolean).join(' · '));
    if (d.camera) row('camera', d.camera, [d.aperture && `ƒ/${d.aperture}`, d.exposure, d.focalLength && `${Math.round(d.focalLength)} mm`, d.iso && `ISO ${d.iso}`].filter(Boolean).join(' · ') || d.lens);
    if (d.lens && d.camera) rows.at(-1).querySelector('.s')?.after(h('div.s', d.lens));
    if (d.gps) {
      row('pin', d.place || `${d.gps.lat.toFixed(5)}, ${d.gps.lng.toFixed(5)}`, d.place ? `${d.gps.lat.toFixed(4)}, ${d.gps.lng.toFixed(4)}` : '');
      rows.at(-1).querySelector('.t').after(mode === 'public'
        ? h('a.s', { href: `https://www.openstreetmap.org/?mlat=${d.gps.lat}&mlon=${d.gps.lng}#map=15/${d.gps.lat}/${d.gps.lng}`, target: '_blank', rel: 'noopener noreferrer' }, 'Show on map')
        : h('a.s', { href: `/map?lat=${d.gps.lat}&lng=${d.gps.lng}`, 'data-link': '' }, 'Show on map'));
    }
    if (d.ownerName) row('user', d.isOwner ? `Added by ${d.ownerName}` : `Shared by ${d.ownerName}`);
    if (d.uploadedAt) row('upload', 'Uploaded', realDate(d.uploadedAt));
    if (d.path) row('server', 'Stored on NAS', d.path);
    // Admins: how often visitors (not signed in) opened this photo, on shared albums and websites.
    if (d.views && mode !== 'public') {
      const v = d.views;
      row('eye', `Opened ${v.allTime.photo.toLocaleString()} ${v.allTime.photo === 1 ? 'time' : 'times'} by visitors`,
        [`${v.last30.photo.toLocaleString()} in the last 30 days`, v.allTime.downloads ? `${v.allTime.downloads.toLocaleString()} downloads` : null, v.enabled ? null : 'analytics is off'].filter(Boolean).join(' · '));
    }

    let desc = null;
    if (owner) desc = captionBox(p, d);
    else if (d.description) desc = h('p', d.description);

    clear(info).append(...[
      h('h3', h('span.grow', 'Info'), h('button.icon-btn', { onClick: () => infoBtn.click() }, icon('x'))),
      desc, ...rows,
      d.people?.length ? h('div', { style: { marginTop: '14px' } }, h('div.label', { style: { marginBottom: '8px' } }, 'People'),
        h('div.chips', d.people.map((pe) => h('a.chip.person-chip', { href: `/people/${pe.id}`, 'data-link': '' },
          h('img', { src: `/api/people/${pe.id}/thumb`, alt: '' }), pe.name || 'Add a name')))) : null,
      owner ? tagsBox(p, d) : null,
      d.albums?.length ? h('div', { style: { marginTop: '14px' } }, h('div.label', { style: { marginBottom: '8px' } }, 'Albums'),
        h('div.chips', d.albums.map((a) => h('a.chip', { href: `/albums/${a.id}`, 'data-link': '' }, a.title)))) : null,
    ].filter(Boolean));
  }

  /**
   * Caption with explicit Save / Cancel: they appear as soon as you type.
   * Enter saves (Shift+Enter for a new line), Esc puts back the saved caption.
   * Unsaved text is saved automatically if you move to another photo or close the viewer.
   *
   * A save only ever writes what was typed into this box, to this box's photo: nothing is
   * saved unless the person typed here and the text differs from the caption the box was
   * loaded with, and the server is told which caption we expect to replace (409 if it moved on).
   */
  function captionBox(p, d) {
    const id = p.id;
    let base = d.description || ''; // the caption as stored, when this box was drawn or last saved
    let typed = false;               // the person has typed in this box since then
    const ta = h('textarea.input', { placeholder: 'Add a caption…', rows: 2, maxlength: 2000, 'aria-label': 'Caption' });
    ta.value = base; // a property, not the value attribute: a textarea ignores that attribute
    const state = h('span.cap-state.muted.small');
    const saveB = h('button.btn.sm.primary', { onClick: () => commit() }, icon('check'), 'Save');
    const cancelB = h('button.btn.sm', { onClick: () => revert() }, 'Cancel');
    const actions = h('div.cap-actions.hidden', saveB, cancelB, h('span.muted.small', 'Enter to save · Esc to cancel'));
    const changed = () => typed && ta.value.trim() !== base.trim();
    const refresh = () => { actions.classList.toggle('hidden', !changed()); if (changed()) state.textContent = ''; };
    const stored = (v) => {
      base = v || '';
      d.description = v ?? null; p.description = v || undefined;
      if (cur() === p) updateCaption();
      opts.onUpdate?.(p);
    };
    let saving = false;
    async function commit({ quiet = false } = {}) {
      if (!changed() || saving) return refresh();
      saving = true; saveB.disabled = true;
      const text = ta.value;
      try {
        const r = await patch(`/api/photos/${id}`, { description: text, expectDescription: base });
        stored(r.photo.description);
        if (ta.value === text) typed = false;
        if (ta.isConnected && !typed) { ta.value = base; state.textContent = '✓ Saved'; setTimeout(() => { state.textContent = ''; }, 2500); }
        if (quiet) toast('Caption saved');
      } catch (e) {
        if (e.status === 409 && e.data && 'description' in e.data) {
          // Someone (or another tab) changed it: show theirs; keep what was typed in the box if it's still open.
          stored(e.data.description);
          if (!ta.isConnected) typed = false;
        }
        toastError(e);
      } finally { saving = false; saveB.disabled = false; refresh(); }
    }
    function revert() { ta.value = base; typed = false; refresh(); ta.blur(); }
    ta.addEventListener('input', () => { typed = true; refresh(); });
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); revert(); }
    });
    pendingCaption = () => { if (changed()) commit({ quiet: true }); };
    return h('div.caption-box', h('div.row', h('div.label.grow', 'Caption'), state), ta, actions);
  }

  /** Tag chips (click to search, × to remove) and a box to add more. */
  function tagsBox(p, d) {
    const chips = h('div.chips');
    const input = h('input.input.tag-input', { placeholder: 'Add a tag, then press Enter', list: 'wp-tag-list', maxlength: 60 });
    const apply = async (body) => {
      try { const r = await post('/api/tags/apply', { ids: [p.id], ...body }); d.tags = r.tags || []; draw(); } catch (e) { toastError(e); }
    };
    const draw = () => chips.replaceChildren(...(d.tags || []).map((t) => h('span.chip.tag-chip',
      h('a', { href: `/search?tag=${t.id}`, 'data-link': '' }, `#${t.name}`),
      h('button', { title: `Remove “${t.name}”`, 'aria-label': `Remove tag ${t.name}`, onClick: () => apply({ remove: [t.id] }) }, '×'))));
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && input.value.trim()) { const v = input.value; input.value = ''; apply({ add: v.split(',') }); }
    });
    draw();
    tagSuggestions();
    return h('div', { style: { marginTop: '14px' } }, h('div.label', { style: { marginBottom: '8px' } }, 'Tags'), chips, input);
  }

  async function toggleFav() {
    const p = cur();
    try {
      await patch(`/api/photos/${p.id}`, { favorite: !p.favorite });
      p.favorite = !p.favorite;
      favBtn.classList.toggle('active', p.favorite);
      opts.onUpdate?.(p);
    } catch (e) { toastError(e); }
  }

  function download() {
    const p = cur();
    if (mode === 'public' || isVideo(p)) return downloadUrl(urls.original(p));
    loadDetails(p).then((d) => exportDialog({ ...p, ...d })).catch(toastError);
  }

  async function trash() {
    const p = cur();
    if (mode === 'locked') {
      if (!(await confirmDialog({ title: 'Delete forever?', message: 'Items in the locked folder skip the trash. This cannot be undone.', confirmLabel: 'Delete forever', danger: true }))) return;
      try {
        await post('/api/photos/batch', { action: 'delete', ids: [p.id] });
        photos.splice(index, 1); opts.onRemove?.([p.id]);
        if (!photos.length) return close();
        if (index >= photos.length) index = photos.length - 1;
        return show();
      } catch (e) { return toastError(e); }
    }
    try {
      await post('/api/photos/batch', { action: 'trash', ids: [p.id] });
      toast('Moved to trash', { action: { label: 'Undo', onClick: () => post('/api/photos/batch', { action: 'restore', ids: [p.id] }).then(() => opts.onRestore?.()) } });
      photos.splice(index, 1);
      opts.onRemove?.([p.id]);
      if (!photos.length) return close();
      if (index >= photos.length) index = photos.length - 1;
      show();
    } catch (e) { toastError(e); }
  }

  async function rotate() {
    const p = cur();
    try {
      const d = await loadDetails(p);
      const edits = { ...(d.edits || {}), rotate: ((d.edits?.rotate || 0) + 90) % 360 };
      const r = await put(`/api/photos/${p.id}/edits`, { edits });
      applyUpdate(r.photo);
    } catch (e) { toastError(e); }
  }

  async function autoEnhance() {
    const p = cur();
    try {
      const d = await loadDetails(p);
      const before = d.edits || null;
      const { adjustments: a } = await apiGet(`/api/photos/${p.id}/enhance`);
      if (!a.brightness && !a.contrast && !a.saturation && !a.warmth) return toast('This photo already looks good');
      const edits = { ...(before || {}), brightness: a.brightness, contrast: a.contrast, saturation: a.saturation, warmth: a.warmth };
      const r = await put(`/api/photos/${p.id}/edits`, { edits });
      applyUpdate(r.photo);
      toast('Enhanced — your original is untouched', { action: { label: 'Undo', onClick: async () => {
        try { const u = await put(`/api/photos/${p.id}/edits`, { edits: before || {} }); if (cur() === p) applyUpdate(u.photo); } catch (e) { toastError(e); }
      } } });
    } catch (e) { toastError(e); }
  }

  async function moveLocked(lock) {
    const p = cur();
    try {
      await post('/api/photos/batch', { action: lock ? 'lock' : 'unlock', ids: [p.id] });
      toast(lock ? 'Moved to locked folder' : 'Moved out of locked folder');
      photos.splice(index, 1);
      opts.onRemove?.([p.id]);
      if (!photos.length) return close();
      if (index >= photos.length) index = photos.length - 1;
      show();
    } catch (e) {
      if (e.data?.needPin) {
        toast('Set up your locked folder first', { action: { label: 'Set up', onClick: () => { close(); window.dispatchEvent(new CustomEvent('wp:navigate', { detail: '/locked' })); } } });
      } else toastError(e);
    }
  }

  function applyUpdate(updated) {
    const p = cur();
    Object.assign(p, { version: updated.version, width: updated.width, height: updated.height, edited: updated.edited });
    details.set(p.id, { ...(details.get(p.id) || {}), ...updated, isOwner: true, albums: details.get(p.id)?.albums });
    opts.onUpdate?.(p);
    show();
  }

  async function edit() {
    flushCaption();
    const p = cur();
    try {
      const d = await loadDetails(p);
      root.classList.add('hidden');
      openEditor({ ...p, ...d }, {
        onSaved: (updated) => applyUpdate(updated),
        onClose: () => root.classList.remove('hidden'),
      });
    } catch (e) { toastError(e); }
  }

  function more() {
    const p = cur();
    const owner = isOwner(p);
    popover(moreBtn, [
      owner && !isVideo(p) && { icon: 'wand', label: 'Auto-enhance', onClick: autoEnhance },
      owner && !isVideo(p) && { icon: 'rotcw', label: 'Rotate', onClick: rotate },
      owner && !isVideo(p) && p.edited && { icon: 'restore', label: 'Revert to original', onClick: async () => {
        if (!(await confirmDialog({ title: 'Revert to the original?', message: 'This removes all edits (crop, rotation, colour and filters) from this photo. The original file was never changed.', confirmLabel: 'Revert to original' }))) return;
        try { const r = await put(`/api/photos/${p.id}/edits`, { edits: {} }); applyUpdate(r.photo); toast('Reverted to the original'); } catch (e) { toastError(e); }
      } },
      owner && mode !== 'locked' && { icon: 'lock', label: 'Move to locked folder', onClick: () => moveLocked(true) },
      owner && mode === 'locked' && { icon: 'unlock', label: 'Move out of locked folder', onClick: () => moveLocked(false) },
      owner && mode !== 'locked' && { icon: 'archive', label: p.archived ? 'Unarchive' : 'Archive', onClick: async () => {
        try {
          await patch(`/api/photos/${p.id}`, { archived: !p.archived });
          p.archived = !p.archived;
          toast(p.archived ? 'Archived' : 'Unarchived');
          opts.onUpdate?.(p);
        } catch (e) { toastError(e); }
      } },
      { icon: 'download', label: 'Download original', onClick: () => downloadUrl(urls.original(p)) },
      ...(opts.extraActions?.(p, { close, remove: (ids) => { photos.splice(index, 1); opts.onRemove?.(ids); photos.length ? (index = Math.min(index, photos.length - 1), show()) : close(); } }) || []),
    ]);
  }

  function go(d) {
    const n = index + d;
    if (n < 0 || n >= photos.length) return;
    index = n;
    show();
  }

  function toggleSlideshow() {
    if (slideshow) { clearInterval(slideshow); slideshow = null; playBtn.replaceChildren(icon('play')); return; }
    playBtn.replaceChildren(icon('pause'));
    slideshow = setInterval(() => { if (index >= photos.length - 1) index = -1; go(1); }, 4000);
  }

  // ---- zoom & pan ----
  function resetZoom() { zoom = { s: 1, x: 0, y: 0 }; applyZoom(); }
  function applyZoom() {
    img.style.transformOrigin = 'center center';
    img.style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.s})`;
    img.classList.toggle('zoomed', zoom.s > 1);
    if (zoom.s > 1) stopLive();
    updateCaption();
    if (zoom.s > 1.6 && !img.dataset.full) {
      const p = cur();
      const big = new Image();
      big.onload = () => { if (cur() === p) { img.src = big.src; img.dataset.full = '1'; } };
      big.src = urls.img(p, 'full');
    }
    if (zoom.s === 1) delete img.dataset.full;
  }
  function setZoom(s, cx, cy) {
    const r = img.getBoundingClientRect();
    const ox = (cx ?? r.left + r.width / 2) - (r.left + r.width / 2);
    const oy = (cy ?? r.top + r.height / 2) - (r.top + r.height / 2);
    const k = s / zoom.s;
    zoom.x = s === 1 ? 0 : zoom.x - ox * (k - 1);
    zoom.y = s === 1 ? 0 : zoom.y - oy * (k - 1);
    zoom.s = s;
    applyZoom();
  }
  let drag = null, moved = false;
  img.addEventListener('pointerdown', (e) => { moved = false; if (zoom.s > 1) { drag = { x: e.clientX - zoom.x, y: e.clientY - zoom.y }; img.setPointerCapture(e.pointerId); } });
  img.addEventListener('pointermove', (e) => { if (!drag) return; moved = true; zoom.x = e.clientX - drag.x; zoom.y = e.clientY - drag.y; applyZoom(); });
  img.addEventListener('pointerup', () => { drag = null; });
  img.addEventListener('click', (e) => { if (!moved && !isVideo(cur())) setZoom(zoom.s > 1 ? 1 : 2.5, e.clientX, e.clientY); });
  stage.addEventListener('wheel', (e) => {
    if (isVideo(cur())) return;
    e.preventDefault();
    const s = Math.min(8, Math.max(1, zoom.s * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    setZoom(s < 1.03 ? 1 : s, e.clientX, e.clientY);
  }, { passive: false });
  // Touch swipe navigation
  let touchX = null;
  stage.addEventListener('touchstart', (e) => { if (zoom.s === 1 && e.touches.length === 1) touchX = e.touches[0].clientX; }, { passive: true });
  stage.addEventListener('touchend', (e) => {
    if (touchX == null) return;
    const dx = e.changedTouches[0].clientX - touchX;
    if (Math.abs(dx) > 60) go(dx < 0 ? 1 : -1);
    touchX = null;
  });

  const onIdle = () => { root.classList.remove('idle'); clearTimeout(idleTimer); idleTimer = setTimeout(() => root.classList.add('idle'), 2500); };
  root.addEventListener('mousemove', onIdle);

  function onKey(e) {
    if (root.classList.contains('hidden') || document.querySelector('.overlay')) return;
    if (e.target.matches('input, textarea')) return;
    const p = cur();
    switch (e.key) {
      case 'Escape': zoom.s > 1 ? resetZoom() : close(); break;
      case 'ArrowLeft': go(-1); break;
      case 'ArrowRight': go(1); break;
      case 'i': infoBtn.click(); break;
      case 'c': if (albumMode()) setPanel(panel === 'comments' ? null : 'comments'); break;
      case 'f': if (isOwner(p)) toggleFav(); break;
      case 'e': if (isOwner(p)) edit(); break;
      case 'Delete': case 'Backspace': if (isOwner(p)) trash(); break;
      case ' ': e.preventDefault(); if (isVideo(p)) { video.paused ? video.play() : video.pause(); } else toggleSlideshow(); break;
      default: return;
    }
    e.preventDefault();
  }
  document.addEventListener('keydown', onKey);

  function close() {
    flushCaption();
    stopVideo();
    stopLive();
    if (slideshow) clearInterval(slideshow);
    clearTimeout(idleTimer);
    document.removeEventListener('keydown', onKey);
    root.remove();
    document.body.style.overflow = '';
    opts.onClose?.();
  }

  info.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-link]');
    if (a) { e.preventDefault(); close(); window.dispatchEvent(new CustomEvent('wp:navigate', { detail: a.getAttribute('href') })); }
  });

  show();
  onIdle();
  return { close };
}
