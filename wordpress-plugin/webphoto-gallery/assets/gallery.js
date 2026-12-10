/* WebPhoto Gallery lightbox: no dependencies. Links work without it (they open the photo). */
(function () {
	'use strict';
	var L = window.webphotoGalleryL10n || {};
	var t = function (k, d) { return L[k] || d; };
	var lb, stage, captionEl, subEl, countEl, dlEl, prevEl, nextEl, items = [], index = 0, lastFocus = null;

	function el(tag, cls, attrs) {
		var e = document.createElement(tag);
		if (cls) e.className = cls;
		if (attrs) for (var k in attrs) e.setAttribute(k, attrs[k]);
		return e;
	}

	function build() {
		lb = el('div', 'webphoto-lb', { role: 'dialog', 'aria-modal': 'true', 'aria-label': t('dialog', 'Photo viewer'), hidden: '' });
		stage = el('div', 'webphoto-lb__stage');
		var close = el('button', 'webphoto-lb__close', { type: 'button', 'aria-label': t('close', 'Close') });
		close.textContent = '×';
		dlEl = el('a', 'webphoto-lb__btn webphoto-lb__download', { 'aria-label': t('download', 'Download original'), title: t('download', 'Download original'), download: '' });
		dlEl.textContent = '↓';
		prevEl = el('button', 'webphoto-lb__prev', { type: 'button', 'aria-label': t('previous', 'Previous photo') });
		prevEl.textContent = '‹';
		nextEl = el('button', 'webphoto-lb__next', { type: 'button', 'aria-label': t('next', 'Next photo') });
		nextEl.textContent = '›';
		var bar = el('div', 'webphoto-lb__bar');
		var text = el('div', 'webphoto-lb__text');
		captionEl = el('span', 'webphoto-lb__caption');
		subEl = el('span', 'webphoto-lb__sub');
		countEl = el('span', 'webphoto-lb__count', { 'aria-live': 'polite' });
		text.appendChild(captionEl); text.appendChild(subEl);
		bar.appendChild(text); bar.appendChild(countEl);
		lb.appendChild(stage); lb.appendChild(bar);
		lb.appendChild(prevEl); lb.appendChild(nextEl); lb.appendChild(dlEl); lb.appendChild(close);
		document.body.appendChild(lb);

		close.addEventListener('click', hide);
		prevEl.addEventListener('click', function () { go(-1); });
		nextEl.addEventListener('click', function () { go(1); });
		stage.addEventListener('click', function (e) { if (e.target === stage) hide(); });
		document.addEventListener('keydown', function (e) {
			if (lb.hidden) return;
			if (e.key === 'Escape') { e.preventDefault(); hide(); }
			else if (e.key === 'ArrowLeft') { e.preventDefault(); go(-1); }
			else if (e.key === 'ArrowRight') { e.preventDefault(); go(1); }
			else if (e.key === 'Tab') trapFocus(e);
		});
		var x0 = null;
		stage.addEventListener('touchstart', function (e) { x0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
		stage.addEventListener('touchend', function (e) {
			if (x0 === null) return;
			var dx = e.changedTouches[0].clientX - x0;
			if (Math.abs(dx) > 50) go(dx < 0 ? 1 : -1);
			x0 = null;
		});
	}

	function trapFocus(e) {
		var f = Array.prototype.filter.call(lb.querySelectorAll('button, a[href], video'), function (n) { return n.offsetParent !== null; });
		if (!f.length) return;
		var first = f[0], last = f[f.length - 1];
		if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
		else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
	}

	function render() {
		var a = items[index];
		var d = a.dataset;
		stage.textContent = '';
		var media;
		if (d.type === 'video') {
			media = el('video', '', { controls: '', autoplay: '', playsinline: '', preload: 'metadata' });
			if (d.poster) media.setAttribute('poster', d.poster);
			media.src = a.href;
		} else {
			media = el('img', '', { alt: (a.querySelector('img') || {}).alt || '' });
			media.src = a.href;
		}
		stage.appendChild(media);
		seen(a);
		captionEl.textContent = d.caption || '';
		var sub = [d.date, d.filename].filter(Boolean).join(' · ');
		subEl.textContent = sub;
		countEl.textContent = t('counter', '%1$s of %2$s').replace('%1$s', index + 1).replace('%2$s', items.length);
		if (d.download) { dlEl.href = d.download; dlEl.hidden = false; } else { dlEl.removeAttribute('href'); dlEl.hidden = true; }
		prevEl.hidden = nextEl.hidden = items.length < 2;
		// Warm the next photo.
		var n = items[(index + 1) % items.length];
		if (n && n !== a && n.dataset.type !== 'video') { var pre = new Image(); pre.src = n.href; }
	}

	/* Tell WebPhoto this photo was looked at (its visitor analytics): a tiny image request, once per photo per page. */
	function seen(a) {
		var u = a.dataset.seen;
		if (!u || a.dataset.seenSent) return;
		a.dataset.seenSent = '1';
		var b = new Image();
		b.referrerPolicy = 'no-referrer-when-downgrade';
		b.src = u;
	}

	function go(step) {
		if (items.length < 2) return;
		index = (index + step + items.length) % items.length;
		render();
	}

	function show(list, i) {
		if (!lb) build();
		items = list; index = i; lastFocus = document.activeElement;
		lb.hidden = false;
		document.documentElement.classList.add('webphoto-lb-open');
		render();
		lb.querySelector('.webphoto-lb__close').focus();
	}

	function hide() {
		lb.hidden = true;
		stage.textContent = ''; // stops any playing video
		document.documentElement.classList.remove('webphoto-lb-open');
		if (lastFocus && lastFocus.focus) lastFocus.focus();
	}

	document.addEventListener('click', function (e) {
		if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		var a = e.target.closest && e.target.closest('.webphoto-gallery[data-webphoto-lightbox="1"] a.webphoto-gallery__link');
		if (!a) return;
		var gallery = a.closest('.webphoto-gallery');
		var list = Array.prototype.slice.call(gallery.querySelectorAll('a.webphoto-gallery__link'));
		e.preventDefault();
		show(list, list.indexOf(a));
	});

	// Slideshows: previous/next arrows (swiping and scrolling work without them).
	function slideshows() {
		Array.prototype.forEach.call(document.querySelectorAll('.webphoto-gallery--slideshow .webphoto-gallery__grid'), function (grid) {
			if (grid.parentNode.classList.contains('webphoto-gallery__stage')) return;
			var stage = el('div', 'webphoto-gallery__stage');
			grid.parentNode.insertBefore(stage, grid);
			stage.appendChild(grid);
			var prev = el('button', 'webphoto-gallery__nav webphoto-gallery__nav--prev', { type: 'button', 'aria-label': t('previous', 'Previous photo') });
			var next = el('button', 'webphoto-gallery__nav webphoto-gallery__nav--next', { type: 'button', 'aria-label': t('next', 'Next photo') });
			prev.textContent = '‹';
			next.textContent = '›';
			stage.appendChild(prev);
			stage.appendChild(next);
			var step = function (dir) { grid.scrollBy({ left: dir * grid.clientWidth, behavior: 'smooth' }); };
			var update = function () {
				prev.disabled = grid.scrollLeft <= 2;
				next.disabled = grid.scrollLeft + grid.clientWidth >= grid.scrollWidth - 2;
			};
			prev.addEventListener('click', function () { step(-1); });
			next.addEventListener('click', function () { step(1); });
			grid.addEventListener('scroll', update, { passive: true });
			window.addEventListener('resize', update);
			update();
		});
	}
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', slideshows); else slideshows();
})();
