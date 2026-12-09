<?php
/**
 * REST endpoints for the editor's picker and the settings page's live check.
 * Only signed-in editors (edit_posts) can use the picker; only admins can run the check.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

add_action( 'rest_api_init', 'webphoto_gallery_rest_routes' );

function webphoto_gallery_rest_routes() {
	$editor = function () {
		return current_user_can( 'edit_posts' );
	};
	register_rest_route(
		'webphoto-gallery/v1',
		'/albums',
		array(
			'methods'             => 'GET',
			'callback'            => 'webphoto_gallery_rest_albums',
			'permission_callback' => $editor,
		)
	);
	register_rest_route(
		'webphoto-gallery/v1',
		'/album',
		array(
			'methods'             => 'GET',
			'callback'            => 'webphoto_gallery_rest_album',
			'permission_callback' => $editor,
			'args'                => array( 'ref' => array( 'type' => 'string', 'required' => true ) ),
		)
	);
	register_rest_route(
		'webphoto-gallery/v1',
		'/check',
		array(
			'methods'             => 'POST',
			'callback'            => 'webphoto_gallery_rest_check',
			'permission_callback' => function () {
				return current_user_can( 'manage_options' );
			},
		)
	);
}

/** An album as the picker shows it: no share settings, just what a card needs. */
function webphoto_gallery_card( $a, $token, $kind ) {
	$slug = ( isset( $a['visibility'] ) && 'public' === $a['visibility'] && ! empty( $a['slug'] ) ) ? (string) $a['slug'] : '';
	$locked = ! empty( $a['locked'] ) || ! empty( $a['hasPassword'] );
	$frame  = $locked ? null : webphoto_gallery_cover_frame( $a );
	return array(
		'ref'    => '' !== $slug ? $slug : 's:' . $token,
		'kind'   => $kind,
		'title'  => isset( $a['title'] ) ? (string) $a['title'] : '',
		'count'  => isset( $a['count'] ) ? (int) $a['count'] : 0,
		'range'  => webphoto_gallery_short_range( isset( $a['firstAt'] ) ? $a['firstAt'] : null, isset( $a['lastAt'] ) ? $a['lastAt'] : null ),
		'cover'  => ( ! $locked && ! empty( $a['cover']['id'] ) ) ? webphoto_gallery_photo_url( $token, $a['cover'], $frame && $frame[2] >= 1.25 ? 'preview' : 'thumb' ) : '',
		// The cover's framing from WebPhoto: [ x%, y%, zoom ] or null.
		'coverFrame' => $frame,
		'locked' => $locked,
		// Raw times (ms) so the picker can sort like WebPhoto does. Dates an album hides are null.
		'firstAt'   => isset( $a['firstAt'] ) && is_numeric( $a['firstAt'] ) ? (float) $a['firstAt'] : null,
		'lastAt'    => isset( $a['lastAt'] ) && is_numeric( $a['lastAt'] ) ? (float) $a['lastAt'] : null,
		'updatedAt' => isset( $a['updatedAt'] ) && is_numeric( $a['updatedAt'] ) ? (float) $a['updatedAt'] : null,
		'url'    => webphoto_gallery_album_page_url( $token, '' !== $slug ? $slug : null ),
	);
}

function webphoto_gallery_rest_albums() {
	if ( '' === webphoto_gallery_public_url() ) {
		return array(
			'configured' => false,
			'public'     => array(),
			'shared'     => array(),
			'settings'   => current_user_can( 'manage_options' ) ? admin_url( 'options-general.php?page=webphoto-gallery' ) : '',
		);
	}
	$out = array(
		'configured'   => true,
		'public'       => array(),
		'shared'       => array(),
		'error'        => null,
		'accountError' => null,
		'connected'    => false,
		'settings'     => current_user_can( 'manage_options' ) ? admin_url( 'options-general.php?page=webphoto-gallery' ) : '',
	);

	$res = webphoto_gallery_get( '/explore', true );
	if ( $res['error'] ) {
		$out['error'] = $res['error'];
	}
	$seen = array();
	foreach ( (array) ( isset( $res['body']['albums'] ) ? $res['body']['albums'] : array() ) as $a ) {
		if ( empty( $a['token'] ) || ! preg_match( '~^[A-Za-z0-9_-]+$~', (string) $a['token'] ) ) {
			continue;
		}
		$a['visibility']           = 'public';
		$seen[ (string) $a['token'] ] = true;
		$out['public'][]           = webphoto_gallery_card( $a, (string) $a['token'], 'public' );
	}

	// Albums that can't be shown (password protected) go last.
	usort( $out['public'], function ( $x, $y ) {
		return (int) $x['locked'] - (int) $y['locked'];
	} );

	// Albums shared by link aren't public, so contributors (who can't publish) don't get the list:
	// they can still paste an album's link. Filter to change who may see it.
	if ( ! current_user_can( apply_filters( 'webphoto_gallery_shared_albums_capability', 'publish_posts' ) ) ) {
		$out['connected']    = '' !== webphoto_gallery_api_key();
		$out['accountError'] = $out['connected'] ? __( 'Ask an editor to add albums shared by link, or paste the album’s link above.', 'webphoto-gallery' ) : null;
		return $out;
	}
	$acct             = webphoto_gallery_account_albums();
	$out['connected']    = $acct['connected'];
	$out['accountError'] = $acct['error'];
	foreach ( $acct['albums'] as $a ) {
		$token = (string) $a['shareToken'];
		if ( isset( $seen[ $token ] ) ) {
			continue; // Already listed as a public gallery.
		}
		if ( empty( $a['count'] ) ) {
			continue;
		}
		$out['shared'][] = webphoto_gallery_card( $a, $token, 'link' );
	}
	usort( $out['shared'], function ( $x, $y ) {
		return (int) $x['locked'] - (int) $y['locked'];
	} );
	return $out;
}

function webphoto_gallery_rest_album( WP_REST_Request $req ) {
	$data = webphoto_gallery_load_album( (string) $req['ref'], true );
	if ( $data['needPassword'] ) {
		return array(
			'needPassword' => true,
			'title'        => $data['title'],
			'error'        => __( 'This album has a password, so it can’t be shown on your site. Remove the password in WebPhoto, or link to the album instead.', 'webphoto-gallery' ),
		);
	}
	if ( $data['error'] ) {
		return array( 'error' => $data['error'] );
	}
	$album  = $data['album'];
	$token  = $data['token'];
	$meta   = isset( $album['shareMeta'] ) && is_array( $album['shareMeta'] ) ? $album['shareMeta'] : array();
	$photos = array();
	foreach ( $data['photos'] as $p ) {
		if ( ! isset( $p['id'] ) ) {
			continue;
		}
		$photos[] = array(
			'id'      => (string) $p['id'],
			'thumb'   => webphoto_gallery_photo_url( $token, $p, 'thumb' ),
			'preview' => webphoto_gallery_photo_url( $token, $p, 'preview' ),
			'video'   => isset( $p['type'] ) && 'video' === $p['type'],
			'caption' => ! empty( $meta['caption'] ) && ! empty( $p['description'] ) ? (string) $p['description'] : '',
			'w'       => isset( $p['width'] ) ? (int) $p['width'] : 0,
			'h'       => isset( $p['height'] ) ? (int) $p['height'] : 0,
			// For the picker's Oldest/Newest sort; WebPhoto leaves it out when the album hides dates.
			'takenAt' => isset( $p['takenAt'] ) && is_numeric( $p['takenAt'] ) ? (float) $p['takenAt'] : null,
		);
	}
	$parsed = webphoto_gallery_parse_ref( (string) $req['ref'] );
	$slug   = ( isset( $album['visibility'] ) && 'public' === $album['visibility'] && ! empty( $album['slug'] ) ) ? (string) $album['slug'] : '';
	return array(
		'ref'    => '' !== $slug ? $slug : 's:' . $token,
		'title'  => isset( $album['title'] ) ? (string) $album['title'] : '',
		'count'  => count( $photos ),
		'range'  => webphoto_gallery_short_range( isset( $album['firstAt'] ) ? $album['firstAt'] : null, isset( $album['lastAt'] ) ? $album['lastAt'] : null ),
		'url'    => webphoto_gallery_album_page_url( $token, '' !== $slug ? $slug : null ),
		'photos' => $photos,
		'customOrder' => ! empty( $album['customOrder'] ),
		'shared' => '' === $slug,
		'pasted' => $parsed ? $parsed['type'] : '',
	);
}

/**
 * Test addresses and an account key without saving them.
 * Each check reports ok (true/false/null for "couldn't tell") and a plain-English message.
 */
function webphoto_gallery_rest_check( WP_REST_Request $req ) {
	$server   = webphoto_gallery_clean_url( (string) $req->get_param( 'server' ) );
	$internal = webphoto_gallery_clean_url( (string) $req->get_param( 'internal' ) );
	$key      = trim( (string) $req->get_param( 'key' ) );
	$fetch = '' !== $internal ? $internal : $server;
	// The saved key is only ever sent to the saved address, never to one being typed in.
	if ( '' === $key && $req->get_param( 'useSavedKey' ) && $fetch === webphoto_gallery_fetch_url() ) {
		$key = webphoto_gallery_api_key();
	}
	$out   = array( 'server' => null, 'images' => null, 'account' => null );

	if ( '' === $server ) {
		$out['server'] = array( 'ok' => false, 'message' => __( 'Enter the address you use to open WebPhoto, like https://photos.example.com', 'webphoto-gallery' ) );
		return $out;
	}
	if ( preg_match( '~^http://~i', $server ) && ! preg_match( '~^http://(localhost|127\.|\[::1\])~i', $server ) ) {
		$https_hint = __( 'Tip: use the https:// address. Browsers may block photos from an http:// address on an https:// site.', 'webphoto-gallery' );
	}

	$res = webphoto_gallery_http( $fetch . '/api/public/explore' );
	if ( 0 === $res['status'] ) {
		$out['server'] = array(
			'ok'      => false,
			'message' => sprintf(
				/* translators: %s: address */
				__( 'WordPress couldn’t reach %s. Check the address. If WordPress runs on the same network as WebPhoto, open “WordPress is on the same network” below and give the local address.', 'webphoto-gallery' ),
				$fetch
			),
			'detail'  => $res['error'],
		);
		return $out;
	}
	if ( $res['error'] || ! isset( $res['body']['albums'] ) ) {
		$out['server'] = array( 'ok' => false, 'message' => __( 'Something answered at that address, but it isn’t WebPhoto. Check the address.', 'webphoto-gallery' ) );
		return $out;
	}
	$albums  = (array) $res['body']['albums'];
	$open    = array_values( array_filter( $albums, function ( $a ) {
		return empty( $a['locked'] );
	} ) );
	$message = sprintf(
		/* translators: %d: number of public galleries */
		_n( 'Connected. %d public gallery found.', 'Connected. %d public galleries found.', count( $albums ), 'webphoto-gallery' ),
		count( $albums )
	);
	if ( isset( $https_hint ) ) {
		$message .= ' ' . $https_hint;
	}
	$out['server'] = array( 'ok' => true, 'message' => $message, 'count' => count( $albums ) );

	// Will visitors' browsers be allowed to show the photos? Check one cover's headers.
	if ( $open && ! empty( $open[0]['cover']['id'] ) && ! empty( $open[0]['token'] ) ) {
		$img = webphoto_gallery_http( $fetch . '/api/public/albums/' . rawurlencode( $open[0]['token'] ) . '/photos/' . rawurlencode( $open[0]['cover']['id'] ) . '/img/thumb', '', 'HEAD' );
		$h   = array_change_key_case( $img['headers'], CASE_LOWER );
		$corp = isset( $h['cross-origin-resource-policy'] ) ? strtolower( is_array( $h['cross-origin-resource-policy'] ) ? end( $h['cross-origin-resource-policy'] ) : $h['cross-origin-resource-policy'] ) : '';
		if ( $img['status'] >= 200 && $img['status'] < 300 ) {
			$out['images'] = ( '' === $corp || 'cross-origin' === $corp )
				? array( 'ok' => true, 'message' => __( 'Photos can be shown on this site.', 'webphoto-gallery' ) )
				: array( 'ok' => false, 'message' => __( 'This WebPhoto version doesn’t let other sites show its photos yet. Update WebPhoto to the latest version.', 'webphoto-gallery' ) );
		}
	}

	if ( '' !== $key ) {
		$me = webphoto_gallery_http( $fetch . '/api/auth/me', $key );
		if ( 401 === $me['status'] || 403 === $me['status'] || empty( $me['body']['user'] ) ) {
			$out['account'] = array( 'ok' => false, 'message' => __( 'WebPhoto didn’t accept this key. Copy it again, or create a new one in WebPhoto under Settings → API keys.', 'webphoto-gallery' ) );
		} else {
			$u    = $me['body']['user'];
			$name = ! empty( $u['displayName'] ) ? $u['displayName'] : ( ! empty( $u['display_name'] ) ? $u['display_name'] : ( isset( $u['username'] ) ? $u['username'] : '' ) );
			$scope = isset( $me['body']['apiKey']['scope'] ) ? (string) $me['body']['apiKey']['scope'] : '';
			if ( 'sites' !== $scope ) {
				$out['account'] = array( 'ok' => false, 'message' => webphoto_gallery_wrong_key_message() );
				return $out;
			}
			$list = webphoto_gallery_http( $fetch . '/api/albums', $key );
			if ( $list['error'] ) {
				$out['account'] = array(
					'ok'      => false,
					/* translators: 1: WebPhoto user name, 2: error message */
					'message' => sprintf( __( 'Signed in as %1$s, but WebPhoto wouldn’t list your albums: %2$s', 'webphoto-gallery' ), $name, $list['error'] ),
				);
				return $out;
			}
			$now  = time() * 1000;
			$c    = array( 'public' => 0, 'link' => 0, 'locked' => 0 );
			foreach ( (array) ( isset( $list['body']['albums'] ) ? $list['body']['albums'] : array() ) as $a ) {
				$vis = isset( $a['visibility'] ) ? $a['visibility'] : 'private';
				if ( 'private' === $vis || ( ! empty( $a['expiresAt'] ) && $a['expiresAt'] < $now ) ) {
					continue;
				} elseif ( ! empty( $a['hasPassword'] ) ) {
					$c['locked']++;
				} elseif ( 'link' === $vis ) {
					$c['link']++;
				} else {
					$c['public']++;
				}
			}
			$total = array_sum( $c );
			$parts = array(
				/* translators: %d: number of albums */
				sprintf( _n( '%d public gallery', '%d public galleries', $c['public'], 'webphoto-gallery' ), $c['public'] ),
				/* translators: %d: number of albums */
				sprintf( _n( '%d shared by link', '%d shared by link', $c['link'], 'webphoto-gallery' ), $c['link'] ),
			);
			if ( $c['locked'] ) {
				/* translators: %d: number of albums */
				$parts[] = sprintf( _n( '%d with a password (can’t be shown)', '%d with a password (can’t be shown)', $c['locked'], 'webphoto-gallery' ), $c['locked'] );
			}
			$message = sprintf(
				/* translators: 1: WebPhoto user name, 2: number of albums, 3: list like "3 public galleries, 2 shared by link" */
				_n( 'Connected as %1$s. You share %2$d album: %3$s.', 'Connected as %1$s. You share %2$d albums: %3$s.', $total, 'webphoto-gallery' ),
				$name,
				$total,
				implode( ', ', $parts )
			);
			if ( 0 === $c['link'] ) {
				$message .= ' ' . __( 'The picker shows public galleries and albums shared by link. To offer an album here without listing it publicly, open it in WebPhoto, choose Share, and pick “Anyone with the link”. Private albums never appear.', 'webphoto-gallery' );
			}
			$out['account'] = array( 'ok' => true, 'message' => $message );
		}
	}
	return $out;
}
