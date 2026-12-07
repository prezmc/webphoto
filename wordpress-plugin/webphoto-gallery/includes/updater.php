<?php
/**
 * Updates from the plugin's GitHub release, shown in WordPress like any other plugin update:
 * the "new version available" notice, Update now, and optional automatic updates.
 *
 * WordPress (5.8+) asks plugins with an "Update URI" header for their own updates through the
 * update_plugins_{hostname} filter, so wordpress.org is never consulted for this plugin.
 * The check downloads a small info.json published next to the zip; nothing about the site is sent.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'WEBPHOTO_GALLERY_RELEASE', 'https://github.com/prezmc/webphoto/releases/download/wordpress-plugin/' );

add_filter( 'update_plugins_github.com', 'webphoto_gallery_update_check', 10, 3 );
add_filter( 'plugins_api', 'webphoto_gallery_update_details', 10, 3 );
add_action( 'upgrader_process_complete', 'webphoto_gallery_update_forget', 10, 0 );
add_action( 'load-update-core.php', 'webphoto_gallery_update_force_check' );

/** Where info.json lives. Filterable for testing. */
function webphoto_gallery_update_source() {
	return (string) apply_filters( 'webphoto_gallery_update_source', WEBPHOTO_GALLERY_RELEASE );
}

/**
 * The newest release's details, cached for 6 hours (WordPress itself checks about twice a day).
 *
 * @return array|null
 */
function webphoto_gallery_release_info() {
	$cached = get_site_transient( 'webphoto_gallery_release' );
	if ( is_array( $cached ) ) {
		return $cached['info'];
	}
	$source   = webphoto_gallery_update_source();
	$response = wp_remote_get(
		$source . 'info.json',
		array(
			'timeout'    => 10,
			'user-agent' => 'WebPhoto-Gallery-WordPress/' . WEBPHOTO_GALLERY_VERSION,
			'limit_response_size' => MB_IN_BYTES,
			'headers'    => array( 'Accept' => 'application/json' ),
		)
	);
	$info = null;
	if ( ! is_wp_error( $response ) && 200 === (int) wp_remote_retrieve_response_code( $response ) ) {
		$data = json_decode( wp_remote_retrieve_body( $response ), true );
		// Only install packages from the same release location the info came from.
		if ( is_array( $data ) && ! empty( $data['version'] ) && preg_match( '~^\d+(\.\d+){1,3}$~', (string) $data['version'] )
			&& ! empty( $data['download_url'] ) && 0 === strpos( (string) $data['download_url'], $source ) ) {
			$info = array(
				'version'      => (string) $data['version'],
				'download_url' => esc_url_raw( (string) $data['download_url'] ),
				'homepage'     => isset( $data['homepage'] ) ? esc_url_raw( (string) $data['homepage'] ) : '',
				'requires'     => isset( $data['requires'] ) ? sanitize_text_field( (string) $data['requires'] ) : '',
				'requires_php' => isset( $data['requires_php'] ) ? sanitize_text_field( (string) $data['requires_php'] ) : '',
				'tested'       => isset( $data['tested'] ) ? sanitize_text_field( (string) $data['tested'] ) : '',
				'last_updated' => isset( $data['last_updated'] ) ? sanitize_text_field( (string) $data['last_updated'] ) : '',
				'changelog'    => isset( $data['changelog'] ) ? (string) $data['changelog'] : '',
			);
		}
	}
	// A failed check is retried in an hour rather than at every page load.
	set_site_transient( 'webphoto_gallery_release', array( 'info' => $info ), $info ? 6 * HOUR_IN_SECONDS : HOUR_IN_SECONDS );
	return $info;
}

/** update_plugins_github.com: tell WordPress about the newest version. */
function webphoto_gallery_update_check( $update, $plugin_data, $plugin_file ) {
	if ( plugin_basename( WEBPHOTO_GALLERY_FILE ) !== $plugin_file ) {
		return $update;
	}
	$info = webphoto_gallery_release_info();
	if ( ! $info ) {
		return $update;
	}
	return array(
		'id'           => $plugin_data['UpdateURI'],
		'slug'         => 'webphoto-gallery',
		'version'      => (string) $info['version'],
		'url'          => isset( $info['homepage'] ) ? (string) $info['homepage'] : '',
		'package'      => (string) $info['download_url'],
		'tested'       => isset( $info['tested'] ) ? (string) $info['tested'] : '',
		'requires_php' => isset( $info['requires_php'] ) ? (string) $info['requires_php'] : '',
		'icons'        => array(),
	);
}

/** plugins_api: the "View details" window on the Plugins and Updates screens. */
function webphoto_gallery_update_details( $result, $action, $args ) {
	if ( 'plugin_information' !== $action || ! isset( $args->slug ) || 'webphoto-gallery' !== $args->slug ) {
		return $result;
	}
	$info = webphoto_gallery_release_info();
	if ( ! $info ) {
		return $result;
	}
	return (object) array(
		'name'          => 'WebPhoto Gallery',
		'slug'          => 'webphoto-gallery',
		'version'       => (string) $info['version'],
		'author'        => 'WebPhoto',
		'homepage'      => isset( $info['homepage'] ) ? (string) $info['homepage'] : '',
		'requires'      => isset( $info['requires'] ) ? (string) $info['requires'] : '',
		'requires_php'  => isset( $info['requires_php'] ) ? (string) $info['requires_php'] : '',
		'tested'        => isset( $info['tested'] ) ? (string) $info['tested'] : '',
		'last_updated'  => isset( $info['last_updated'] ) ? (string) $info['last_updated'] : '',
		'download_link' => (string) $info['download_url'],
		'sections'      => array(
			'description' => '<p>' . esc_html__( 'Show albums from your self-hosted WebPhoto server on your site as a photo grid with a lightbox.', 'webphoto-gallery' ) . '</p>',
			'changelog'   => webphoto_gallery_changelog_html( isset( $info['changelog'] ) ? (string) $info['changelog'] : '' ),
		),
	);
}

/** readme.txt changelog ("= 1.2.0 =" headings and "* " items) as safe HTML. */
function webphoto_gallery_changelog_html( $text ) {
	$html = '';
	$open = false;
	foreach ( preg_split( '/\r?\n/', $text ) as $line ) {
		$line = trim( $line );
		if ( preg_match( '/^=\s*(.+?)\s*=$/', $line, $m ) ) {
			$html .= ( $open ? '</ul>' : '' ) . '<h4>' . esc_html( $m[1] ) . '</h4>';
			$open  = false;
		} elseif ( 0 === strpos( $line, '* ' ) ) {
			$html .= ( $open ? '' : '<ul>' ) . '<li>' . esc_html( substr( $line, 2 ) ) . '</li>';
			$open  = true;
		}
	}
	return $html . ( $open ? '</ul>' : '' );
}

/** After an update, check again next time instead of trusting the cached answer. */
function webphoto_gallery_update_forget() {
	delete_site_transient( 'webphoto_gallery_release' );
}

/** Dashboard → Updates → "Check again" should really check again. */
function webphoto_gallery_update_force_check() {
	if ( isset( $_GET['force-check'] ) && current_user_can( 'update_plugins' ) ) { // phpcs:ignore WordPress.Security.NonceVerification.Recommended
		delete_site_transient( 'webphoto_gallery_release' );
	}
}

/*
 * "Check for updates" link on the Plugins page, so nobody has to wait for WordPress's twice-a-day check.
 */
add_filter( 'plugin_row_meta', 'webphoto_gallery_check_link', 10, 2 );
add_action( 'admin_post_webphoto_gallery_check_updates', 'webphoto_gallery_check_updates' );
add_action( 'admin_notices', 'webphoto_gallery_check_notice' );

/** Adds the link under the plugin's description. */
function webphoto_gallery_check_link( $links, $file ) {
	if ( plugin_basename( WEBPHOTO_GALLERY_FILE ) === $file && current_user_can( 'update_plugins' ) ) {
		$url     = wp_nonce_url( admin_url( 'admin-post.php?action=webphoto_gallery_check_updates' ), 'webphoto_gallery_check_updates' );
		$links[] = '<a href="' . esc_url( $url ) . '">' . esc_html__( 'Check for updates', 'webphoto-gallery' ) . '</a>';
	}
	return $links;
}

/** Forgets cached answers, asks again right now, and goes back to the Plugins page. */
function webphoto_gallery_check_updates() {
	if ( ! current_user_can( 'update_plugins' ) ) {
		wp_die( esc_html__( 'Sorry, you are not allowed to update plugins.', 'webphoto-gallery' ), 403 );
	}
	check_admin_referer( 'webphoto_gallery_check_updates' );
	delete_site_transient( 'webphoto_gallery_release' );
	delete_site_transient( 'update_plugins' );
	wp_update_plugins();

	$info   = get_site_transient( 'webphoto_gallery_release' );
	$latest = is_array( $info ) && ! empty( $info['info']['version'] ) ? (string) $info['info']['version'] : '';
	if ( '' === $latest ) {
		$result = 'failed';
	} elseif ( version_compare( $latest, WEBPHOTO_GALLERY_VERSION, '>' ) ) {
		$result = 'available';
	} else {
		$result = 'current';
	}
	wp_safe_redirect( add_query_arg( 'webphoto-update-check', $result, admin_url( 'plugins.php' ) ) );
	exit;
}

/** The result of "Check for updates", shown once on the Plugins page. */
function webphoto_gallery_check_notice() {
	// phpcs:ignore WordPress.Security.NonceVerification.Recommended -- only picks which fixed message to show.
	$result = isset( $_GET['webphoto-update-check'] ) ? sanitize_key( wp_unslash( $_GET['webphoto-update-check'] ) ) : '';
	if ( '' === $result || ! current_user_can( 'update_plugins' ) ) {
		return;
	}
	$info   = get_site_transient( 'webphoto_gallery_release' );
	$latest = is_array( $info ) && ! empty( $info['info']['version'] ) ? (string) $info['info']['version'] : '';
	if ( 'available' === $result && '' !== $latest ) {
		/* translators: %s: version number */
		$text  = sprintf( __( 'WebPhoto Gallery %s is available. Click "update now" below.', 'webphoto-gallery' ), $latest );
		$class = 'notice-warning';
	} elseif ( 'current' === $result ) {
		/* translators: %s: version number */
		$text  = sprintf( __( 'WebPhoto Gallery is up to date (version %s).', 'webphoto-gallery' ), WEBPHOTO_GALLERY_VERSION );
		$class = 'notice-success';
	} else {
		$text  = __( 'Couldn\'t reach GitHub to check for WebPhoto Gallery updates. Please try again in a few minutes.', 'webphoto-gallery' );
		$class = 'notice-error';
	}
	printf( '<div class="notice %1$s is-dismissible"><p>%2$s</p></div>', esc_attr( $class ), esc_html( $text ) );
}
