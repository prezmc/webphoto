/* Settings page: checks the WebPhoto address and account key as you type, before saving. */
( function () {
	'use strict';
	var cfg = window.webphotoGallerySettings || {};
	var $ = function ( id ) { return document.getElementById( id ); };
	var server = $( 'webphoto_gallery_server' ), internal = $( 'webphoto_gallery_internal' ), key = $( 'webphoto_gallery_api_key' ), disc = $( 'webphoto_gallery_disconnect' );
	if ( ! server || ! window.wp || ! wp.apiFetch ) return;
	var timer = null, seq = 0;

	function show( id, r ) {
		var el = $( id );
		if ( ! el ) return;
		el.className = 'webphoto-status' + ( r ? ( r.ok === true ? ' is-ok' : r.ok === false ? ' is-bad' : ' is-wait' ) : '' );
		el.textContent = r ? r.message : '';
		el.title = r && r.detail ? r.detail : '';
	}

	function check() {
		var n = ++seq;
		var useSaved = cfg.hasKey && ! key.value.trim() && ! ( disc && disc.checked );
		if ( ! server.value.trim() ) {
			show( 'webphoto-status-server', null ); show( 'webphoto-status-images', null ); show( 'webphoto-status-account', null );
			return;
		}
		show( 'webphoto-status-server', { ok: null, message: cfg.checking } );
		wp.apiFetch( {
			path: '/webphoto-gallery/v1/check',
			method: 'POST',
			data: { server: server.value, internal: internal ? internal.value : '', key: key.value.trim(), useSavedKey: useSaved },
		} ).then( function ( r ) {
			if ( n !== seq ) return;
			show( 'webphoto-status-server', r.server );
			show( 'webphoto-status-images', r.images );
			show( 'webphoto-status-account', r.account );
		} ).catch( function ( e ) {
			if ( n !== seq ) return;
			show( 'webphoto-status-server', { ok: false, message: ( e && e.message ) || 'Check failed' } );
		} );
	}

	function soon() { clearTimeout( timer ); timer = setTimeout( check, 600 ); }
	[ server, internal, key ].forEach( function ( el ) { if ( el ) el.addEventListener( 'input', soon ); } );
	if ( disc ) disc.addEventListener( 'change', check );
	check();
} )();
