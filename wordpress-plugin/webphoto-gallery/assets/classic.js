/*
 * Classic editor:
 *  - "Add WebPhoto" opens the picker and inserts the shortcode.
 *  - [webphoto] and [webphoto_galleries] show as a live preview in the visual editor
 *    (like WordPress's own galleries); the pencil reopens the picker.
 */
( function () {
	'use strict';
	var cfg = window.webphotoGalleryClassic || {};

	function shortcode( attrs ) {
		var clean = {};
		Object.keys( attrs ).forEach( function ( k ) {
			var v = attrs[ k ];
			if ( v !== undefined && v !== null && v !== '' ) clean[ k ] = String( v ).replace( /["\[\]]/g, '' );
		} );
		return wp.shortcode.string( { tag: 'webphoto', attrs: clean, type: 'single' } );
	}

	// Apply a picker result to existing attributes, keeping layout options the user set.
	function applyPick( attrs, r ) {
		var a = Object.assign( {}, attrs );
		a.gallery = r.gallery;
		delete a.photos;
		delete a.order;
		delete a.framing;
		if ( r.photos.length ) a.photos = r.photos.join( ',' );
		if ( r.photos.length && r.framing ) a.framing = r.framing; // Pan and zoom of chosen photos.
		else if ( r.order === 'oldest' || r.order === 'newest' ) a.order = r.order;
		// Layout & alignment: only what differs from the defaults goes into the shortcode.
		var defaults = { layout: 'grid', columns: 4, size: 'full', align: '', shape: '', spacing: 'normal', dates: 'no', title: 'no', captions: 'yes' };
		if ( r.display ) {
			Object.keys( defaults ).forEach( function ( k ) {
				delete a[ k ];
				if ( r.display[ k ] !== undefined && String( r.display[ k ] ) !== String( defaults[ k ] ) ) a[ k ] = r.display[ k ];
			} );
			if ( a.layout === 'column' ) { delete a.columns; delete a.shape; } // Not used by a vertical column.
			// One switch for the album's name and its description.
			delete a.description;
			if ( a.title === 'yes' ) a.description = 'yes';
		}
		return a;
	}

	document.addEventListener( 'click', function ( e ) {
		var btn = e.target.closest && e.target.closest( '.webphoto-add-button' );
		if ( ! btn || ! window.WebPhotoPicker ) return;
		e.preventDefault();
		var editorId = btn.getAttribute( 'data-editor' ) || 'content';
		window.WebPhotoPicker.open( {
			display: {},
			wideAlign: !! cfg.wide,
			onSelect: function ( r ) {
				var code = shortcode( applyPick( {}, r ) );
				if ( window.wpActiveEditor !== editorId ) window.wpActiveEditor = editorId;
				if ( typeof window.send_to_editor === 'function' ) {
					window.send_to_editor( '\n' + code + '\n' );
				} else {
					var ta = document.getElementById( editorId );
					if ( ta ) ta.value += '\n' + code + '\n';
				}
			},
		} );
	} );

	if ( ! window.wp || ! wp.mce || ! wp.mce.views || ! wp.apiFetch ) return;

	var escapeHtml = function ( s ) { return String( s ).replace( /[&<>"]/g, function ( c ) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ c ]; } ); };
	var head = cfg.css ? '<link rel="stylesheet" href="' + escapeHtml( cfg.css ) + '">' : '';
	var note = function ( text ) { return '<p style="font:13px/1.5 sans-serif;color:#646970;margin:8px 0">' + escapeHtml( text ) + '</p>'; };

	// WordPress sizes the preview frame only when its HTML changes (and not at all for 3 seconds after
	// an edit), so a photo that loads later, or in a different shape than WebPhoto reported, got cut
	// off. Keep the frame as tall as its content whenever that changes.
	var fitFrame = function ( editor, node ) {
		var self = this;
		var iframe = node && node.querySelector( 'iframe' );
		var doc = iframe && iframe.contentDocument;
		var win = iframe && iframe.contentWindow;
		if ( ! doc || ! doc.body || ! win ) return;
		var fit = function () {
			if ( ! iframe.contentWindow || ! doc.body ) return;
			var h = Math.ceil( parseFloat( win.getComputedStyle( doc.body ).height ) || doc.body.offsetHeight );
			if ( h > 0 && Math.abs( iframe.offsetHeight - h ) > 1 ) {
				iframe.style.height = h + 'px';
				self.iframeHeight = h;
				editor.nodeChanged();
			}
		};
		if ( win.ResizeObserver ) new win.ResizeObserver( fit ).observe( doc.body );
		doc.addEventListener( 'load', fit, true ); // Each photo as it arrives.
		fit();
	};

	// render() (not setIframes) so WordPress keeps the HTML: it reuses a view when the same shortcode
	// comes back (switching a layout back, Visual/Code tabs) and would otherwise show only a spinner.
	var preview = {
		initialize: function () {
			var self = this;
			var show = function ( body ) { self.render( { sandbox: true, head: head, body: body } ); };
			wp.apiFetch( { path: '/webphoto-gallery/v1/preview?text=' + encodeURIComponent( this.text ) } ).then( function ( r ) {
				// Inside the editor's nested frames lazy loading can hold photos back; load them now.
				show( r && r.html ? String( r.html ).replace( / loading="lazy"/g, '' ) : note( cfg.failed || 'Couldn’t load the preview.' ) );
			} ).catch( function () {
				show( note( cfg.failed || 'Couldn’t load the preview.' ) );
			} );
		},
		bindNode: fitFrame,
	};

	wp.mce.views.register( 'webphoto', Object.assign( {}, preview, {
		edit: function ( text, update ) {
			var found = wp.shortcode.next( 'webphoto', text );
			var attrs = found ? Object.assign( {}, found.shortcode.attrs.named ) : {};
			window.WebPhotoPicker.open( {
				gallery: attrs.gallery || '',
				photos: attrs.photos ? String( attrs.photos ).split( ',' ).map( function ( s ) { return s.trim(); } ).filter( Boolean ) : [],
				order: attrs.order,
				framing: attrs.framing || '',
				display: {
					layout: attrs.layout || 'grid',
					columns: attrs.columns ? parseInt( attrs.columns, 10 ) || 4 : 4,
					size: attrs.size || 'full',
					align: attrs.align || '',
					shape: attrs.shape || '',
					spacing: attrs.spacing || 'normal',
					dates: /^(yes|1|true|on|show)$/i.test( attrs.dates || '' ) ? 'yes' : 'no',
					title: /^(yes|1|true|on|show)$/i.test( attrs.title || '' ) ? 'yes' : 'no',
					captions: /^(no|0|false|off|hide)$/i.test( attrs.captions || '' ) ? 'no' : 'yes',
				},
				wideAlign: !! cfg.wide,
				onSelect: function ( r ) { update( shortcode( applyPick( attrs, r ) ) ); },
			} );
		},
	} ) );
	wp.mce.views.register( 'webphoto_galleries', Object.assign( {}, preview ) );
} )();
