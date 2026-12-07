<?php
/**
 * Talks to WebPhoto's public, no-login API from the server and caches the answers in transients.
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
 * GET a path under /api/public on the WebPhoto server, cached.
 *
 * @return array{status:int,body:array|null,error:string|null}
 */
function webphoto_gallery_get( $path ) {
	$base = webphoto_gallery_fetch_url();
	if ( '' === $base ) {
		return array( 'status' => 0, 'body' => null, 'error' => __( 'The WebPhoto server address is not set (Settings → WebPhoto Gallery).', 'webphoto-gallery' ) );
	}
	$key    = 'webphoto_' . md5( $base . '|' . $path );
	$cached = get_transient( $key );
	if ( is_array( $cached ) ) {
		return $cached;
	}

	$response = wp_remote_get(
		$base . '/api/public' . $path,
		array(
			'timeout'     => 10,
			'redirection' => 2,
			'headers'     => array( 'Accept' => 'application/json' ),
			'user-agent'  => 'WebPhoto-Gallery-WordPress/' . WEBPHOTO_GALLERY_VERSION,
		)
	);

	if ( is_wp_error( $response ) ) {
		$result = array( 'status' => 0, 'body' => null, 'error' => $response->get_error_message() );
		$ttl    = MINUTE_IN_SECONDS; // Don't hammer a server that is down, but recover quickly.
	} else {
		$status = (int) wp_remote_retrieve_response_code( $response );
		$body   = json_decode( wp_remote_retrieve_body( $response ), true );
		$body   = is_array( $body ) ? $body : null;
		$error  = null;
		if ( $status < 200 || $status >= 300 ) {
			$error = ( $body && isset( $body['error'] ) ) ? (string) $body['error'] : sprintf( /* translators: %d: HTTP status */ __( 'WebPhoto answered with HTTP %d.', 'webphoto-gallery' ), $status );
		} elseif ( null === $body ) {
			$error = __( 'WebPhoto sent an answer that is not JSON. Is the server address right?', 'webphoto-gallery' );
		}
		$result = array( 'status' => $status, 'body' => $body, 'error' => $error );
		$ttl    = $error ? MINUTE_IN_SECONDS : webphoto_gallery_cache_seconds();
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
		update_option( 'webphoto_gallery_cache_keys', array_slice( $keys, -500 ), false );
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
function webphoto_gallery_load_album( $ref ) {
	$out    = array( 'album' => null, 'photos' => array(), 'token' => null, 'status' => 0, 'error' => null, 'needPassword' => false, 'title' => '' );
	$parsed = webphoto_gallery_parse_ref( $ref );
	if ( ! $parsed ) {
		$out['error'] = __( 'Give a gallery name (as in /g/<name>), a public gallery link or a shared album link.', 'webphoto-gallery' );
		return $out;
	}

	$token = $parsed['value'];
	if ( 'slug' === $parsed['type'] ) {
		$res = webphoto_gallery_get( '/g/' . rawurlencode( $parsed['value'] ) );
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

	$res           = webphoto_gallery_get( '/albums/' . rawurlencode( $token ) );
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
