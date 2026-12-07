/* Classic editor: "Add WebPhoto" opens the picker and inserts the shortcode. */
( function () {
	'use strict';
	document.addEventListener( 'click', function ( e ) {
		var btn = e.target.closest && e.target.closest( '.webphoto-add-button' );
		if ( ! btn || ! window.WebPhotoPicker ) return;
		e.preventDefault();
		var editorId = btn.getAttribute( 'data-editor' ) || 'content';
		window.WebPhotoPicker.open( {
			onSelect: function ( r ) {
				var esc = function ( s ) { return String( s ).replace( /["\[\]]/g, '' ); };
				var code = '[webphoto gallery="' + esc( r.gallery ) + '"' + ( r.photos.length ? ' photos="' + r.photos.map( esc ).join( ',' ) + '"' : ( r.order === 'oldest' ? ' order="oldest"' : '' ) ) + ']';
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
} )();
