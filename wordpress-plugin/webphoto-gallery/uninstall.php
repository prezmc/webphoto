<?php
/**
 * Removes the plugin's settings and cached album data.
 */

if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	exit;
}

foreach ( (array) get_option( 'webphoto_gallery_cache_keys', array() ) as $webphoto_gallery_key ) {
	delete_transient( $webphoto_gallery_key );
}
delete_option( 'webphoto_gallery_cache_keys' );
delete_option( 'webphoto_gallery_server' );
delete_option( 'webphoto_gallery_internal' );
delete_option( 'webphoto_gallery_api_key' );
delete_option( 'webphoto_gallery_cache_minutes' );
delete_site_transient( 'webphoto_gallery_release' );
