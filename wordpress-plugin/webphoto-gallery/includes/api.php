<?php
/**
 * Talks to WebPhoto from the server and caches the answers in transients.
 *
 * Visitors' pages only use WebPhoto's public, no-login API. The optional account key (a
 * read-only WebPhoto API key) is used only in the editor's picker, to list albums shared by link.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/** Public address of the WebPhoto server, as visitors' browsers reach it (no trailing slash). */
function webphoto_gallery_public_url() {
	return untrailingslashit( (string) get_option( 'webphoto_gallery_server', '' ) );
}

/** Address WordPress itself uses to fetch album data; defaults to the public one. */
function webphoto_gallery_fetch_url() {
	$internal = untrailingslashit( (string) get_option( 'webphoto_gallery_internal', '' ) );
	return '' !== $internal ? $internal : webphoto_gallery_public_url();
}

function webphoto_gallery_api_key() {
	return (string) get_option( 'webphoto_gallery_api_key', '' );
}

function webphoto_gallery_cache_seconds() {
	$minutes = (int) get_option( 'webphoto_gallery_cache_minutes', 15 );
	return max( 0, $minutes ) * MINUTE_IN_SECONDS;
}

/**
 * Work out which album a shortcode or block points at.
 *
 * Accepts a gallery slug ("summer-trip"), a public gallery URL (…/g/summer-trip),
 * a shared link (…/s/<token>) or a bare token prefixed with "s:".
 *
 * @return array{type:string,value:string}|null
 */
function webphoto_gallery_parse_ref( $ref ) {
	$ref = trim( (string) $ref );
	if ( '' === $ref ) {
		return null;
	}
	if ( preg_match( '~/s/([A-Za-z0-9_-]+)/?(?:[?#].*)?$~', $ref, $m ) ) {
		return array( 'type' => 'token', 'value' => $m[1] );
	}
	if ( preg_match( '~/g/([A-Za-z0-9-]+)/?(?:[?#].*)?$~', $ref, $m ) ) {
		return array( 'type' => 'slug', 'value' => strtolower( $m[1] ) );
	}
	if ( preg_match( '~^s:([A-Za-z0-9_-]+)$~', $ref, $m ) ) {
		return array( 'type' => 'token', 'value' => $m[1] );
	}
	if ( preg_match( '~^[A-Za-z0-9-]+$~', $ref ) ) {
		return array( 'type' => 'slug', 'value' => strtolower( $ref ) );
	}
	return null;
}

/**
 * One HTTP GET to WebPhoto, uncached.
 *
 * @return array{status:int,body:array|null,error:string|null,headers:array}
 */
function webphoto_gallery_http( $url, $key = '', $method = 'GET', $timeout = 10 ) {
	$headers = array( 'Accept' => 'application/json' );
	if ( '' !== $key ) {
		$headers['Authorization'] = 'Bearer ' . $key;
	}
	$response = wp_remote_request(
		$url,
		array(
			'method'      => $method,
			'timeout'     => $timeout,
			'redirection' => 2,
			'headers'     => $headers,
			'user-agent'  => 'WebPhoto-Gallery-WordPress/' . WEBPHOTO_GALLERY_VERSION,
		)
	);
	if ( is_wp_error( $response ) ) {
		return array( 'status' => 0, 'body' => null, 'error' => $response->get_error_message(), 'headers' => array() );
	}
	$status = (int) wp_remote_retrieve_response_code( $response );
	$body   = 'HEAD' === $method ? null : json_decode( wp_remote_retrieve_body( $response ), true );
	$body   = is_array( $body ) ? $body : null;
	$error  = null;
	if ( $status < 200 || $status >= 300 ) {
		$error = ( $body && isset( $body['error'] ) ) ? (string) $body['error'] : sprintf( /* translators: %d: HTTP status */ __( 'WebPhoto answered with HTTP %d.', 'webphoto-gallery' ), $status );
	} elseif ( null === $body && 'HEAD' !== $method ) {
		$error = __( 'That address answered, but not like WebPhoto does. Check the address.', 'webphoto-gallery' );
	}
	$headers = wp_remote_retrieve_headers( $response );
	return array( 'status' => $status, 'body' => $body, 'error' => $error, 'headers' => is_object( $headers ) ? $headers->getAll() : (array) $headers );
}

/**
 * GET a path under /api/public on the WebPhoto server, cached.
 *
 * Visitors never wait for WebPhoto once a gallery has been loaded before: when the saved
 * copy is older than the cache time, the page uses it straight away and a background job
 * (WP-Cron) fetches a fresh one for the next visitor. The last good copy is kept for 30 days,
 * which also covers WebPhoto being offline.
 *
 * @param string $path  Path under /api/public.
 * @param bool   $fresh Always ask WebPhoto (editor picker, background refresh).
 * @return array{status:int,body:array|null,error:string|null}
 */
function webphoto_gallery_get( $path, $fresh = false ) {
	$base = webphoto_gallery_fetch_url();
	if ( '' === $base ) {
		return array( 'status' => 0, 'body' => null, 'error' => __( 'The WebPhoto address is not set (Settings → WebPhoto Gallery).', 'webphoto-gallery' ) );
	}
	$key = 'webphoto_' . md5( $base . '|' . $path );
	if ( ! $fresh ) {
		$cached = get_transient( $key );
		if ( is_array( $cached ) ) {
			return $cached; // Still fresh.
		}
		$last = get_transient( $key . '_ok' );
		if ( is_array( $last ) ) {
			webphoto_gallery_schedule_refresh( $path );
			return $last; // Stale but good: show it now, refresh in the background.
		}
	}
	return webphoto_gallery_fetch( $base, $key, $path, $fresh ? 10 : 5 );
}

/** Ask WebPhoto now and store the answer. */
function webphoto_gallery_fetch( $base, $key, $path, $timeout ) {
	$res    = webphoto_gallery_http( $base . '/api/public' . $path, '', 'GET', $timeout );
	$result = array( 'status' => $res['status'], 'body' => $res['body'], 'error' => $res['error'] );
	$down   = 0 === $res['status'] || $res['status'] >= 500;

	if ( ! $result['error'] ) {
		set_transient( $key . '_ok', $result, 30 * DAY_IN_SECONDS );
		$ttl = webphoto_gallery_cache_seconds();
	} else {
		if ( $down ) {
			$last = get_transient( $key . '_ok' );
			if ( is_array( $last ) ) {
				$result = $last; // WebPhoto is offline: keep showing what we had.
			}
		} else {
			delete_transient( $key . '_ok' ); // Gone for real (sharing turned off, deleted): stop showing it.
		}
		$ttl = MINUTE_IN_SECONDS; // Don't hammer a server that is down, but recover quickly.
	}

	if ( $ttl > 0 ) {
		set_transient( $key, $result, $ttl );
	}
	webphoto_gallery_remember_key( $key, $path );
	return $result;
}

add_action( 'webphoto_gallery_refresh', 'webphoto_gallery_refresh_path' );

/** Background refresh (WP-Cron); runs after the visitor's page has been sent. */
function webphoto_gallery_refresh_path( $path ) {
	$base = webphoto_gallery_fetch_url();
	if ( '' !== $base && is_string( $path ) ) {
		webphoto_gallery_fetch( $base, 'webphoto_' . md5( $base . '|' . $path ), $path, 10 );
	}
}

function webphoto_gallery_schedule_refresh( $path ) {
	if ( ! wp_next_scheduled( 'webphoto_gallery_refresh', array( $path ) ) ) {
		wp_schedule_single_event( time(), 'webphoto_gallery_refresh', array( $path ) );
	}
}

/** Remember which paths we cache (key => path), so they can be cleared or refreshed together. */
function webphoto_gallery_remember_key( $key, $path ) {
	$keys = get_option( 'webphoto_gallery_cache_keys', array() );
	if ( ! is_array( $keys ) || ( $keys && isset( $keys[0] ) ) ) {
		$keys = array(); // Older plugin versions kept a plain list.
	}
	if ( ! isset( $keys[ $key ] ) ) {
		$keys[ $key ] = (string) $path;
		update_option( 'webphoto_gallery_cache_keys', array_slice( $keys, -1000, null, true ), false );
	}
}

/** Forget everything (address changed, uninstall). */
function webphoto_gallery_clear_cache() {
	$keys = get_option( 'webphoto_gallery_cache_keys', array() );
	foreach ( (array) $keys as $k => $v ) {
		$key = is_string( $k ) ? $k : (string) $v;
		delete_transient( $key );
		delete_transient( $key . '_ok' );
	}
	update_option( 'webphoto_gallery_cache_keys', array(), false );
}

/**
 * "Refresh all galleries now": fetch every known gallery again here, in the admin's request,
 * so visitors get the new version without anyone waiting. Stops after 25 seconds; anything
 * left is refreshed in the background.
 */
function webphoto_gallery_refresh_all() {
	$base  = webphoto_gallery_fetch_url();
	$keys  = get_option( 'webphoto_gallery_cache_keys', array() );
	$start = microtime( true );
	foreach ( (array) $keys as $key => $path ) {
		if ( ! is_string( $key ) ) {
			continue;
		}
		delete_transient( $key );
		if ( '' === $base || microtime( true ) - $start > 25 ) {
			webphoto_gallery_schedule_refresh( $path );
			continue;
		}
		webphoto_gallery_fetch( $base, $key, $path, 10 );
	}
}

/**
 * Load an album and its photos.
 *
 * @return array{album:array|null,photos:array,token:string|null,status:int,error:string|null,needPassword:bool,title:string}
 */
function webphoto_gallery_load_album( $ref, $fresh = false ) {
	$out    = array( 'album' => null, 'photos' => array(), 'token' => null, 'status' => 0, 'error' => null, 'needPassword' => false, 'title' => '' );
	$parsed = webphoto_gallery_parse_ref( $ref );
	if ( ! $parsed ) {
		$out['error'] = __( 'That doesn’t look like a WebPhoto gallery or shared album link.', 'webphoto-gallery' );
		return $out;
	}

	$token = $parsed['value'];
	if ( 'slug' === $parsed['type'] ) {
		$res = webphoto_gallery_get( '/g/' . rawurlencode( $parsed['value'] ), $fresh );
		if ( $res['error'] || empty( $res['body']['token'] ) ) {
			$out['status'] = $res['status'];
			$out['error']  = $res['error'] ? $res['error'] : __( 'Gallery not found.', 'webphoto-gallery' );
			return $out;
		}
		$token = (string) $res['body']['token'];
	}
	if ( ! preg_match( '~^[A-Za-z0-9_-]+$~', $token ) ) {
		$out['error'] = __( 'WebPhoto sent an invalid album link.', 'webphoto-gallery' );
		return $out;
	}
	$out['token'] = $token;

	$res           = webphoto_gallery_get( '/albums/' . rawurlencode( $token ), $fresh );
	$out['status'] = $res['status'];
	if ( 401 === $res['status'] && ! empty( $res['body']['needPassword'] ) ) {
		// Password-protected albums are never embedded: the visitor has to open them on WebPhoto.
		$out['needPassword'] = true;
		$out['title']        = isset( $res['body']['title'] ) ? (string) $res['body']['title'] : '';
		return $out;
	}
	if ( $res['error'] || empty( $res['body']['album'] ) ) {
		$out['error'] = $res['error'] ? $res['error'] : __( 'Album not found.', 'webphoto-gallery' );
		return $out;
	}
	$out['album']  = $res['body']['album'];
	$out['photos'] = isset( $res['body']['photos'] ) && is_array( $res['body']['photos'] ) ? $res['body']['photos'] : array();
	return $out;
}

/**
 * Albums of the connected WebPhoto account that are shared by link (no password, not expired).
 *
 * @return array{albums:array,error:string|null,connected:bool}
 */
function webphoto_gallery_account_albums() {
	$key = webphoto_gallery_api_key();
	if ( '' === $key || '' === webphoto_gallery_fetch_url() ) {
		return array( 'albums' => array(), 'error' => null, 'connected' => false );
	}
	$res = webphoto_gallery_http( webphoto_gallery_fetch_url() . '/api/albums', $key );
	if ( $res['error'] ) {
		$msg = 401 === $res['status'] ? __( 'WebPhoto didn’t accept the account key. It may have been revoked; add a new one in Settings → WebPhoto Gallery.', 'webphoto-gallery' ) : $res['error'];
		return array( 'albums' => array(), 'error' => $msg, 'connected' => true );
	}
	$now    = time() * 1000;
	$albums = array();
	foreach ( (array) ( isset( $res['body']['albums'] ) ? $res['body']['albums'] : array() ) as $a ) {
		if ( empty( $a['shareToken'] ) || ! preg_match( '~^[A-Za-z0-9_-]+$~', (string) $a['shareToken'] ) ) {
			continue;
		}
		if ( ! isset( $a['visibility'] ) || ! in_array( $a['visibility'], array( 'link', 'public' ), true ) ) {
			continue;
		}
		if ( ! empty( $a['expiresAt'] ) && $a['expiresAt'] < $now ) {
			continue;
		}
		$albums[] = $a;
	}
	return array( 'albums' => $albums, 'error' => null, 'connected' => true );
}

/** URLs on the WebPhoto server, as visitors' browsers reach it. */
function webphoto_gallery_album_page_url( $token, $slug = null ) {
	$base = webphoto_gallery_public_url();
	if ( $slug && preg_match( '~^[a-z0-9-]+$~', $slug ) ) {
		return $base . '/g/' . $slug;
	}
	return $base . '/s/' . rawurlencode( $token );
}

function webphoto_gallery_photo_url( $token, $photo, $what ) {
	$base = webphoto_gallery_public_url() . '/api/public/albums/' . rawurlencode( $token ) . '/photos/' . rawurlencode( (string) $photo['id'] );
	switch ( $what ) {
		case 'video':
			return $base . '/video';
		case 'original':
			return $base . '/original';
		default: // thumb, preview, full
			return $base . '/img/' . $what . '?v=' . rawurlencode( (string) ( isset( $photo['version'] ) ? $photo['version'] : 0 ) );
	}
}

/** "Jan 2026" or "Jan – Jun 2026" for album cards, or '' when the album hides dates. */
function webphoto_gallery_short_range( $first, $last ) {
	if ( ! is_numeric( $first ) || ! is_numeric( $last ) ) {
		return '';
	}
	$a = wp_date( 'M Y', (int) floor( $first / 1000 ) );
	$b = wp_date( 'M Y', (int) floor( $last / 1000 ) );
	return $a === $b ? $a : $a . ' – ' . $b;
}
