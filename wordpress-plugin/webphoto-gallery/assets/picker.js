/*
 * WebPhoto picker: a dialog to choose an album, or particular photos from it.
 * Used by the block editor and the classic editor's "Add WebPhoto" button.
 *
 *   WebPhotoPicker.open({ gallery: 'summer-trip', photos: [], pick: false, onSelect: function (r) {} })
 *   r = { gallery: 'summer-trip' | 's:<token>', photos: ['id', …] (empty = whole album), title: 'Summer Trip' }
 */
( function () {
	'use strict';
	var L = window.webphotoGalleryPicker || {};
	var t = function ( k, d ) { return L[ k ] || d; };
	var fmt = function ( s ) { var a = arguments; return String( s ).replace( /%(\d)\$[sd]/g, function ( m, i ) { return a[ +i ]; } ); };
	var plural = function ( n, one, many ) { return fmt( n === 1 ? one : many, n ); };

	function el( tag, attrs, kids ) {
		var e = document.createElement( tag );
		if ( attrs ) {
			for ( var k in attrs ) {
				if ( attrs[ k ] == null || attrs[ k ] === false ) continue;
				if ( k === 'class' ) e.className = attrs[ k ];
				else if ( k === 'text' ) e.textContent = attrs[ k ];
				else if ( k.indexOf( 'on' ) === 0 ) e.addEventListener( k.slice( 2 ), attrs[ k ] );
				else e.setAttribute( k, attrs[ k ] === true ? '' : attrs[ k ] );
			}
		}
		( kids || [] ).forEach( function ( c ) { if ( c ) e.appendChild( typeof c === 'string' ? document.createTextNode( c ) : c ); } );
		return e;
	}

	var store = {
		get: function ( k, d ) { try { return window.localStorage.getItem( 'webphotoPicker.' + k ) || d; } catch ( e ) { return d; } },
		set: function ( k, v ) { try { window.localStorage.setItem( 'webphotoPicker.' + k, v ); } catch ( e ) {} },
	};
	// Same choices and labels as WebPhoto's own sort menus.
	var ALBUM_SORTS = [ [ 'newest', 'sortNewestPhotos', 'Newest photos' ], [ 'oldest', 'sortOldestPhotos', 'Oldest photos' ], [ 'recent', 'sortRecent', 'Recently updated' ], [ 'title', 'sortTitle', 'Title A–Z' ], [ 'count', 'sortCount', 'Most photos' ] ];
	// How the photos sit in the post (classic editor only; blocks have these in the sidebar).
	var DISPLAY_DEFAULTS = { layout: 'grid', columns: 4, size: 'full', align: '', shape: '', spacing: 'normal', dates: 'no', title: 'no', captions: 'yes' };
	var DISPLAY = {
		layout: [ [ 'grid', 'layoutGrid', 'Grid' ], [ 'mosaic', 'layoutMosaic', 'Featured (one big photo)' ], [ 'slideshow', 'layoutSlideshow', 'Slideshow' ], [ 'masonry', 'layoutMasonry', 'Whole photos (masonry)' ], [ 'column', 'layoutColumn', 'Vertical column (whole photos)' ] ],
		align: [ [ '', 'alignNone', 'None' ], [ 'left', 'alignLeft', 'Left, text wraps around' ], [ 'center', 'alignCenter', 'Center' ], [ 'right', 'alignRight', 'Right, text wraps around' ], [ 'wide', 'alignWide', 'Wide' ], [ 'full', 'alignFull', 'Full width' ] ],
		size: [ [ 'small', 'sizeSmall', 'Small' ], [ 'medium', 'sizeMedium', 'Medium' ], [ 'large', 'sizeLarge', 'Large' ], [ 'full', 'sizeFull', 'Fill the width' ] ],
		shape: [ [ '', 'shapeDefault', 'Default' ], [ 'square', 'shapeSquare', 'Square' ], [ 'landscape', 'shapeLandscape', 'Landscape (3:2)' ], [ 'portrait', 'shapePortrait', 'Portrait (2:3)' ], [ 'wide', 'shapeWide', 'Widescreen (16:9)' ] ],
		spacing: [ [ 'none', 'spacingNone', 'None' ], [ 'small', 'spacingSmall', 'Small' ], [ 'normal', 'spacingNormal', 'Normal' ], [ 'large', 'spacingLarge', 'Large' ] ],
		dates: [ [ 'no', 'datesHidden', 'Hidden' ], [ 'yes', 'datesShown', 'Shown' ] ],
		title: [ [ 'no', 'datesHidden', 'Hidden' ], [ 'yes', 'datesShown', 'Shown' ] ],
		captions: [ [ 'yes', 'datesShown', 'Shown' ], [ 'no', 'datesHidden', 'Hidden' ] ],
	};
	var PHOTO_SORTS = [ [ 'album', 'sortAlbumOrder', 'Album order' ], [ 'oldest', 'sortOldest', 'Oldest first' ], [ 'newest', 'sortNewest', 'Newest first' ] ];
	var num = function ( v, d ) { return typeof v === 'number' ? v : d; };
	var ALBUM_CMP = {
		newest: function ( a, b ) { return num( b.lastAt, -Infinity ) - num( a.lastAt, -Infinity ); },
		oldest: function ( a, b ) { return num( a.firstAt, Infinity ) - num( b.firstAt, Infinity ); },
		recent: function ( a, b ) { return num( b.updatedAt, 0 ) - num( a.updatedAt, 0 ); },
		title: function ( a, b ) { return a.title.localeCompare( b.title, undefined, { numeric: true, sensitivity: 'base' } ); },
		count: function ( a, b ) { return b.count - a.count; },
	};
	// Same rules as the page (includes/render.php): WebPhoto sends the album's own order
	// (arranged by hand, or oldest first); "oldest"/"newest" sort by date when the album shows dates.
	function orderPhotos( photos, sort, custom ) {
		if ( sort !== 'oldest' && sort !== 'newest' ) return photos;
		var dated = photos.every( function ( p ) { return typeof p.takenAt === 'number'; } );
		if ( ! dated ) return sort === 'newest' && ! custom ? photos.slice().reverse() : photos;
		var dir = sort === 'newest' ? -1 : 1;
		return photos.slice().sort( function ( x, y ) { return ( ( x.takenAt - y.takenAt ) || ( x.id < y.id ? -1 : x.id > y.id ? 1 : 0 ) ) * dir; } );
	}
	function sortSelect( sorts, value, onChange ) {
		var sel = el( 'select', { class: 'wpp-sort', 'aria-label': t( 'sortBy', 'Sort' ) } );
		sorts.forEach( function ( d ) { sel.appendChild( el( 'option', { value: d[ 0 ], selected: d[ 0 ] === value } , [ t( d[ 1 ], d[ 2 ] ) ] ) ); } );
		sel.addEventListener( 'change', function () { onChange( sel.value ); } );
		return sel;
	}

	function api( path ) {
		if ( window.wp && wp.apiFetch ) return wp.apiFetch( { path: '/webphoto-gallery/v1' + path } );
		return Promise.reject( new Error( 'wp.apiFetch missing' ) );
	}

	function open( opts ) {
		opts = opts || {};
		var state = {
			view: 'albums', tab: 'public', query: '',
			albums: null, album: null,
			mode: opts.photos && opts.photos.length ? 'pick' : 'all',
			albumSort: store.get( 'albumSort', 'newest' ),
			photoSort: opts.order === 'oldest' || opts.order === 'newest' ? opts.order : 'album',
			picked: ( opts.photos || [] ).slice(),
			display: opts.display ? Object.assign( {}, DISPLAY_DEFAULTS, opts.display ) : null,
		};
		var lastFocus = document.activeElement;

		var titleEl = el( 'h2', { id: 'wpp-title', class: 'wpp-title', text: t( 'title', 'Add photos from WebPhoto' ) } );
		var backBtn = el( 'button', { type: 'button', class: 'wpp-iconbtn wpp-back', 'aria-label': t( 'back', 'All albums' ), hidden: true, onclick: function () { showAlbums(); } }, [ '‹' ] );
		var closeBtn = el( 'button', { type: 'button', class: 'wpp-iconbtn', 'aria-label': t( 'close', 'Close' ), onclick: close }, [ '×' ] );
		var body = el( 'div', { class: 'wpp-body' } );
		var footLeft = el( 'div', { class: 'wpp-foot-left' } );
		var cancelBtn = el( 'button', { type: 'button', class: 'button wpp-btn', onclick: close }, [ t( 'cancel', 'Cancel' ) ] );
		var primary = el( 'button', { type: 'button', class: 'button button-primary wpp-btn', hidden: true, onclick: done } );
		var dialog = el( 'div', { class: 'wpp', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'wpp-title' }, [
			el( 'div', { class: 'wpp-head' }, [ backBtn, titleEl, closeBtn ] ),
			body,
			el( 'div', { class: 'wpp-foot' }, [ footLeft, el( 'div', { class: 'wpp-foot-right' }, [ cancelBtn, primary ] ) ] ),
		] );
		var backdrop = el( 'div', { class: 'wpp-backdrop', onmousedown: function ( e ) { if ( e.target === backdrop ) close(); } }, [ dialog ] );
		document.body.appendChild( backdrop );
		document.documentElement.classList.add( 'wpp-open' );
		document.addEventListener( 'keydown', onKey, true );

		function onKey( e ) {
			if ( e.key === 'Escape' ) { e.preventDefault(); e.stopPropagation(); close(); }
			else if ( e.key === 'Tab' ) {
				var f = Array.prototype.filter.call( dialog.querySelectorAll( 'button:not([disabled]), input, a[href], [tabindex="0"]' ), function ( n ) { return n.offsetParent !== null; } );
				if ( ! f.length ) return;
				if ( e.shiftKey && document.activeElement === f[ 0 ] ) { e.preventDefault(); f[ f.length - 1 ].focus(); }
				else if ( ! e.shiftKey && document.activeElement === f[ f.length - 1 ] ) { e.preventDefault(); f[ 0 ].focus(); }
			}
		}
		function close() {
			document.removeEventListener( 'keydown', onKey, true );
			backdrop.remove();
			document.documentElement.classList.remove( 'wpp-open' );
			if ( lastFocus && lastFocus.focus ) lastFocus.focus();
		}
		function done() {
			if ( ! state.album ) return;
			var photos = state.mode === 'pick' ? state.picked.slice() : [];
			if ( state.mode === 'pick' && ! photos.length ) return;
			close();
			if ( opts.onSelect ) opts.onSelect( { gallery: state.album.ref, photos: photos, title: state.album.title, order: state.photoSort, display: state.display } );
		}
		// "Layout & alignment": a fold-out row of menus; the summary line says what's chosen.
		function displayPanel() {
			var d = state.display;
			var label = function ( list, v ) { for ( var i = 0; i < list.length; i++ ) if ( list[ i ][ 0 ] === v ) return t( list[ i ][ 1 ], list[ i ][ 2 ] ); return ''; };
			var summary = el( 'summary', { class: 'wpp-display-sum' } );
			var fields = el( 'div', { class: 'wpp-display-fields' } );
			var panel = el( 'details', { class: 'wpp-display', open: !! state.displayOpen, ontoggle: function () { state.displayOpen = panel.open; } }, [ summary, fields ] );
			function field( key, name, list ) {
				var sel = el( 'select', { class: 'wpp-sort' } );
				list.forEach( function ( o ) { sel.appendChild( el( 'option', { value: String( o[ 0 ] ), selected: String( o[ 0 ] ) === String( d[ key ] ) }, [ typeof o[ 1 ] === 'string' ? t( o[ 1 ], o[ 2 ] ) : String( o[ 0 ] ) ] ) ); } );
				sel.addEventListener( 'change', function () {
					var v = key === 'columns' ? parseInt( sel.value, 10 ) : sel.value;
					if ( key === 'layout' ) {
						if ( v === 'slideshow' && d.layout !== 'slideshow' ) d.columns = 1;
						if ( v === 'mosaic' && d.columns < 3 ) d.columns = 3;
						if ( v !== 'slideshow' && d.layout === 'slideshow' && d.columns === 1 ) d.columns = 4;
					}
					d[ key ] = v;
					draw();
				} );
				return el( 'label', { class: 'wpp-display-field' }, [ el( 'span', { text: name } ), sel ] );
			}
			function draw() {
				var cols = [];
				for ( var i = d.layout === 'mosaic' ? 3 : 1; i <= ( d.layout === 'slideshow' ? 4 : 8 ); i++ ) cols.push( [ i, null ] );
				var aligns = opts.wideAlign ? DISPLAY.align : DISPLAY.align.slice( 0, 4 );
				fields.textContent = '';
				fields.appendChild( field( 'layout', t( 'layout', 'Layout' ), DISPLAY.layout ) );
				fields.appendChild( field( 'align', t( 'alignment', 'Alignment' ), aligns ) );
				if ( d.layout !== 'column' ) fields.appendChild( field( 'columns', d.layout === 'slideshow' ? t( 'perView', 'Photos at a time' ) : t( 'columns', 'Columns' ), cols ) );
				fields.appendChild( field( 'size', t( 'photoSize', 'Photo size' ), DISPLAY.size ) );
				if ( d.layout !== 'masonry' && d.layout !== 'column' ) fields.appendChild( field( 'shape', t( 'photoShape', 'Photo shape' ), DISPLAY.shape ) );
				fields.appendChild( field( 'spacing', t( 'spacing', 'Space between photos' ), DISPLAY.spacing ) );
				fields.appendChild( field( 'title', t( 'albumTitle', 'Album title & description' ), DISPLAY.title ) );
				fields.appendChild( field( 'captions', t( 'captions', 'Captions' ), DISPLAY.captions ) );
				fields.appendChild( field( 'dates', t( 'dates', 'Dates' ), DISPLAY.dates ) );
				var bits = [ label( DISPLAY.layout, d.layout ) ];
				if ( d.align ) bits.push( label( DISPLAY.align, d.align ) );
				if ( d.layout !== 'column' ) bits.push( ( d.layout === 'slideshow' ? t( 'perView', 'Photos at a time' ) : t( 'columns', 'Columns' ) ) + ': ' + d.columns );
				bits.push( label( DISPLAY.size, d.size ) );
				summary.textContent = t( 'layoutAlign', 'Layout & alignment' ) + ' — ' + bits.join( ' · ' );
			}
			draw();
			return panel;
		}

		function loading( msg ) {
			body.textContent = '';
			body.appendChild( el( 'div', { class: 'wpp-empty' }, [ el( 'span', { class: 'wpp-spinner', 'aria-hidden': 'true' } ), msg || t( 'loading', 'Loading…' ) ] ) );
		}
		function problem( msg, retry, link ) {
			body.textContent = '';
			body.appendChild( el( 'div', { class: 'wpp-empty wpp-problem' }, [
				el( 'p', { text: msg } ),
				link ? el( 'a', { class: 'button button-primary', href: link, target: '_blank', rel: 'noopener' }, [ t( 'openSettings', 'Open WebPhoto Gallery settings' ) ] ) : null,
				retry ? el( 'button', { type: 'button', class: 'button', onclick: retry }, [ t( 'retry', 'Try again' ) ] ) : null,
			] ) );
		}

		/* ---------- Albums ---------- */
		function showAlbums() {
			state.view = 'albums';
			state.album = null;
			backBtn.hidden = true;
			primary.hidden = true;
			footLeft.textContent = '';
			titleEl.textContent = t( 'title', 'Add photos from WebPhoto' );
			if ( state.albums ) return renderAlbums();
			loading();
			api( '/albums' ).then( function ( r ) {
				state.albums = r;
				if ( ! r.public.length && r.shared.length ) state.tab = 'shared';
				renderAlbums();
			} ).catch( function ( e ) { problem( ( e && e.message ) || t( 'failed', 'Couldn’t load albums.' ), showAlbums ); } );
		}

		function renderAlbums() {
			var r = state.albums;
			if ( ! r.configured ) {
				return problem( t( 'notConfigured', 'Connect WordPress to your WebPhoto server first.' ), null, r.settings || null );
			}
			body.textContent = '';
			var search = el( 'input', { type: 'search', class: 'wpp-search', placeholder: t( 'search', 'Search albums' ), 'aria-label': t( 'search', 'Search albums' ), value: state.query } );
			search.addEventListener( 'input', function () { state.query = search.value; drawGrid(); } );
			var tabs = el( 'div', { class: 'wpp-tabs', role: 'tablist' } );
			[ [ 'public', t( 'tabPublic', 'Public galleries' ), r.public.length ], [ 'shared', t( 'tabShared', 'Shared by link' ), r.shared.length ] ].forEach( function ( d ) {
				tabs.appendChild( el( 'button', {
					type: 'button', role: 'tab', class: 'wpp-tab', 'aria-selected': state.tab === d[ 0 ] ? 'true' : 'false',
					onclick: function () { state.tab = d[ 0 ]; renderAlbums(); },
				}, [ d[ 1 ], el( 'span', { class: 'wpp-tab-count', text: String( d[ 2 ] ) } ) ] ) );
			} );
			var paste = el( 'input', { type: 'url', class: 'wpp-paste', placeholder: t( 'pastePlaceholder', 'Or paste a WebPhoto album link' ), 'aria-label': t( 'pasteLabel', 'WebPhoto album link' ) } );
			var go = el( 'button', { type: 'button', class: 'button', onclick: function () { if ( paste.value.trim() ) showAlbum( paste.value.trim() ); } }, [ t( 'open', 'Open' ) ] );
			paste.addEventListener( 'keydown', function ( e ) { if ( e.key === 'Enter' ) { e.preventDefault(); go.click(); } } );

			var grid = el( 'div', { class: 'wpp-grid wpp-albums' } );
			var albumSort = sortSelect( ALBUM_SORTS, state.albumSort, function ( v ) { state.albumSort = v; store.set( 'albumSort', v ); drawGrid(); } );
			body.appendChild( el( 'div', { class: 'wpp-toolbar' }, [ tabs, el( 'div', { class: 'wpp-toolbar-right' }, [ albumSort, search ] ) ] ) );
			if ( r.error ) body.appendChild( el( 'p', { class: 'wpp-note wpp-note-bad', text: r.error } ) );
			body.appendChild( grid );
			body.appendChild( el( 'div', { class: 'wpp-pasterow' }, [ paste, go ] ) );

			function drawGrid() {
				grid.textContent = '';
				var q = state.query.trim().toLowerCase();
				var cmp = ALBUM_CMP[ state.albumSort ] || ALBUM_CMP.newest;
				var list = ( state.tab === 'shared' ? r.shared : r.public ).filter( function ( a ) { return ! q || a.title.toLowerCase().indexOf( q ) !== -1; } )
					.slice().sort( function ( a, b ) { return ( a.locked - b.locked ) || cmp( a, b ); } );
				if ( state.tab === 'shared' && ! r.connected ) {
					grid.appendChild( el( 'div', { class: 'wpp-empty wpp-wide' }, [
						el( 'p', { text: t( 'connectHint', 'To pick albums you’ve shared by link, connect your WebPhoto account in the plugin settings. It takes a minute.' ) } ),
						r.settings ? el( 'a', { class: 'button', href: r.settings, target: '_blank', rel: 'noopener' }, [ t( 'openSettings', 'Open WebPhoto Gallery settings' ) ] ) : null,
					] ) );
					return;
				}
				if ( state.tab === 'shared' && r.accountError ) {
					grid.appendChild( el( 'p', { class: 'wpp-note wpp-note-bad wpp-wide', text: r.accountError } ) );
				}
				if ( ! list.length ) {
					grid.appendChild( el( 'div', { class: 'wpp-empty wpp-wide', text: q ? t( 'noMatch', 'No albums match.' ) : ( state.tab === 'shared' ? t( 'noShared', 'No albums are shared by link yet. In WebPhoto, open an album and choose Share.' ) : t( 'noPublic', 'No public galleries yet. In WebPhoto, open an album, choose Share and make it public.' ) ) } ) );
					return;
				}
				list.forEach( function ( a ) {
					var meta = [ plural( a.count, t( 'onePhoto', '%1$s photo' ), t( 'manyPhotos', '%1$s photos' ) ) ];
					if ( a.range ) meta.push( a.range );
					var card = el( 'button', {
						type: 'button', class: 'wpp-card' + ( a.locked ? ' is-locked' : '' ), disabled: a.locked,
						title: a.locked ? t( 'lockedHelp', 'This album has a password, so it can’t be shown on your site.' ) : null,
						onclick: function () { showAlbum( a.ref, a ); },
					}, [
						el( 'span', { class: 'wpp-cover' }, [ a.cover ? el( 'img', { src: a.cover, alt: '', loading: 'lazy' } ) : el( 'span', { class: 'wpp-cover-blank', 'aria-hidden': 'true', text: a.locked ? '🔒' : '' } ) ] ),
						el( 'span', { class: 'wpp-card-title', text: a.title } ),
						el( 'span', { class: 'wpp-card-meta', text: a.locked ? t( 'locked', 'Password protected' ) : meta.join( ' · ' ) } ),
					] );
					grid.appendChild( card );
				} );
			}
			drawGrid();
			search.focus();
		}

		/* ---------- One album ---------- */
		function showAlbum( ref, card ) {
			state.view = 'album';
			backBtn.hidden = false;
			titleEl.textContent = card ? card.title : t( 'title', 'Add photos from WebPhoto' );
			footLeft.textContent = '';
			primary.hidden = true;
			loading();
			api( '/album?ref=' + encodeURIComponent( ref ) ).then( function ( a ) {
				if ( a.error ) return problem( a.error, null );
				// Keep only previously chosen photos that are still in the album.
				var ids = {};
				a.photos.forEach( function ( p ) { ids[ p.id ] = p; } );
				state.picked = state.picked.filter( function ( id ) { return ids[ id ]; } );
				state.album = a;
				state.byId = ids;
				renderAlbum();
			} ).catch( function ( e ) { problem( ( e && e.message ) || t( 'failed', 'Couldn’t load the album.' ), function () { showAlbum( ref, card ); } ); } );
		}

		function renderAlbum() {
			var a = state.album;
			titleEl.textContent = a.title;
			body.textContent = '';
			primary.hidden = false;

			var seg = el( 'div', { class: 'wpp-seg', role: 'radiogroup', 'aria-label': t( 'showWhat', 'What to show' ) } );
			[ [ 'all', t( 'wholeAlbum', 'Whole album' ) ], [ 'pick', t( 'choosePhotos', 'Choose photos' ) ] ].forEach( function ( d ) {
				seg.appendChild( el( 'button', {
					type: 'button', role: 'radio', 'aria-checked': state.mode === d[ 0 ] ? 'true' : 'false', class: 'wpp-seg-btn',
					onclick: function () { state.mode = d[ 0 ]; renderAlbum(); },
				}, [ d[ 1 ] ] ) );
			} );
			var meta = [ plural( a.count, t( 'onePhoto', '%1$s photo' ), t( 'manyPhotos', '%1$s photos' ) ) ];
			if ( a.range ) meta.push( a.range );
			var ordered = orderPhotos( a.photos, state.photoSort, a.customOrder );
			var tools = el( 'div', { class: 'wpp-pick-tools' } );
			tools.appendChild( sortSelect( PHOTO_SORTS, state.photoSort, function ( v ) {
				state.photoSort = v;
				var scroll = body.scrollTop;
				renderAlbum();
				body.scrollTop = scroll;
			} ) );
			if ( state.mode === 'pick' ) {
				tools.appendChild( el( 'button', { type: 'button', class: 'button-link', onclick: function () { state.picked = ordered.map( function ( p ) { return p.id; } ); renderAlbum(); } }, [ t( 'selectAll', 'Select all' ) ] ) );
				tools.appendChild( el( 'button', { type: 'button', class: 'button-link', onclick: function () { state.picked = []; renderAlbum(); } }, [ t( 'clear', 'Clear' ) ] ) );
			}
			body.appendChild( el( 'div', { class: 'wpp-toolbar' }, [ seg, el( 'span', { class: 'wpp-meta', text: meta.join( ' · ' ) } ), tools ] ) );
			body.appendChild( el( 'p', { class: 'wpp-note', text: state.mode === 'all'
				? t( 'allHelp', 'Shows every photo in the album, in the order chosen on the right. Photos you add to it later in WebPhoto appear on your site by themselves.' )
				: t( 'pickHelp', 'Click photos in the order you want them shown. Click again to remove.' ) } ) );
			if ( state.display ) body.appendChild( displayPanel() );
			if ( state.mode === 'pick' && a.shared ) {
				body.appendChild( el( 'p', { class: 'wpp-note', text: t( 'sharedNote', 'This album is shared by link, so anyone who sees these photos on your site could open the whole album. To show only a few photos, put them in an album of their own in WebPhoto.' ) } ) );
			}

			var grid = el( 'div', { class: 'wpp-grid wpp-photos' + ( state.mode === 'pick' ? ' is-picking' : '' ) } );
			ordered.forEach( function ( p ) {
				var n = state.picked.indexOf( p.id );
				var img = el( 'img', { src: p.thumb, alt: p.caption || '', loading: 'lazy' } );
				var kids = [ img ];
				if ( p.video ) kids.push( el( 'span', { class: 'wpp-video', 'aria-hidden': 'true' } ) );
				if ( state.mode === 'pick' ) {
					kids.push( el( 'span', { class: 'wpp-check', 'aria-hidden': 'true', text: n >= 0 ? String( n + 1 ) : '' } ) );
					grid.appendChild( el( 'button', {
						type: 'button', class: 'wpp-photo' + ( n >= 0 ? ' is-on' : '' ), 'aria-pressed': n >= 0 ? 'true' : 'false',
						'aria-label': ( p.caption || t( 'photo', 'Photo' ) ) + ( n >= 0 ? ' (' + ( n + 1 ) + ')' : '' ),
						onclick: function () {
							var i = state.picked.indexOf( p.id );
							if ( i >= 0 ) state.picked.splice( i, 1 ); else state.picked.push( p.id );
							var scroll = body.scrollTop;
							renderAlbum();
							body.scrollTop = scroll;
						},
					}, kids ) );
				} else {
					grid.appendChild( el( 'div', { class: 'wpp-photo' }, kids ) );
				}
			} );
			body.appendChild( grid );
			renderFooter();
		}

		function renderFooter() {
			var a = state.album;
			footLeft.textContent = '';
			if ( state.mode === 'all' ) {
				primary.textContent = t( 'addAlbum', 'Add album' );
				primary.disabled = false;
				return;
			}
			var n = state.picked.length;
			primary.textContent = n ? plural( n, t( 'addOne', 'Add %1$s photo' ), t( 'addMany', 'Add %1$s photos' ) ) : t( 'addNone', 'Choose some photos' );
			primary.disabled = ! n;
			if ( ! n ) return;
			// The chosen photos, in order; drag to reorder.
			var tray = el( 'ol', { class: 'wpp-tray', 'aria-label': t( 'order', 'Chosen photos, in order' ) } );
			var dragFrom = null;
			state.picked.forEach( function ( id, i ) {
				var p = state.byId[ id ];
				var li = el( 'li', { draggable: 'true', class: 'wpp-tray-item', title: t( 'dragHelp', 'Drag to change the order' ) }, [ el( 'img', { src: p.thumb, alt: '' } ) ] );
				li.addEventListener( 'dragstart', function ( e ) { dragFrom = i; li.classList.add( 'is-drag' ); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData( 'text/plain', id ); } catch ( x ) {} } );
				li.addEventListener( 'dragend', function () { li.classList.remove( 'is-drag' ); } );
				li.addEventListener( 'dragover', function ( e ) { e.preventDefault(); li.classList.add( 'is-over' ); } );
				li.addEventListener( 'dragleave', function () { li.classList.remove( 'is-over' ); } );
				li.addEventListener( 'drop', function ( e ) {
					e.preventDefault();
					if ( dragFrom === null || dragFrom === i ) return;
					var moved = state.picked.splice( dragFrom, 1 )[ 0 ];
					state.picked.splice( i, 0, moved );
					dragFrom = null;
					var scroll = body.scrollTop;
					renderAlbum();
					body.scrollTop = scroll;
				} );
				tray.appendChild( li );
			} );
			footLeft.appendChild( tray );
			if ( n > 1 ) footLeft.appendChild( el( 'span', { class: 'wpp-tray-help', text: t( 'dragHelp', 'Drag to change the order' ) } ) );
		}

		if ( opts.gallery ) showAlbum( opts.gallery ); else showAlbums();
		if ( opts.pick ) state.mode = 'pick';
		closeBtn.focus();
	}

	window.WebPhotoPicker = { open: open };
} )();
