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
function webphoto_gallery_http( $url, $key = '', $method = 'GET' ) {
	$headers = array( 'Accept' => 'application/json' );
	if ( '' !== $key ) {
		$headers['Authorization'] = 'Bearer ' . $key;
	}
	$response = wp_remote_request(
		$url,
		array(
			'method'      => $method,
			'timeout'     => 10,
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
 * When WebPhoto can't be reached, the last good answer (kept for a week) is used instead,
 * so a gallery doesn't vanish from the site while the server restarts.
 *
 * @param string $path  Path under /api/public.
 * @param bool   $fresh Skip the cache (the editor's picker always wants the current state).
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
			return $cached;
		}
	}

	$res    = webphoto_gallery_http( $base . '/api/public' . $path );
	$result = array( 'status' => $res['status'], 'body' => $res['body'], 'error' => $res['error'] );
	$down   = 0 === $res['status'] || $res['status'] >= 500;

	if ( ! $result['error'] ) {
		set_transient( $key . '_ok', $result, WEEK_IN_SECONDS );
		webphoto_gallery_remember_key( $key . '_ok' );
		$ttl = webphoto_gallery_cache_seconds();
	} else {
		if ( $down ) {
			$last = get_transient( $key . '_ok' );
			if ( is_array( $last ) ) {
				$result = $last; // WebPhoto is offline: keep showing what we had.
			}
		}
		$ttl = MINUTE_IN_SECONDS; // Don't hammer a server that is down, but recover quickly.
	}

	if ( $ttl > 0 ) {
		set_transient( $key, $result, $ttl );
		webphoto_gallery_remember_key( $key );
	}
	return $result;
}

/** Keep a list of our transient keys so "Clear cache" can remove them on any object cache. */
function webphoto_gallery_remember_key( $key ) {
	$keys = get_option( 'webphoto_gallery_cache_keys', array() );
	if ( ! is_array( $keys ) ) {
		$keys = array();
	}
	if ( ! in_array( $key, $keys, true ) ) {
		$keys[] = $key;
		update_option( 'webphoto_gallery_cache_keys', array_slice( $keys, -1000 ), false );
	}
}

function webphoto_gallery_clear_cache() {
	$keys = get_option( 'webphoto_gallery_cache_keys', array() );
	foreach ( (array) $keys as $key ) {
		delete_transient( $key );
	}
	update_option( 'webphoto_gallery_cache_keys', array(), false );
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
