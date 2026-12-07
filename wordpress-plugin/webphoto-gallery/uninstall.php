<?php
/**
 * Removes the plugin's settings and cached album data.
 */

if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	exit;
}

foreach ( (array) get_option( 'webphoto_gallery_cache_keys', array() ) as $webphoto_gallery_k => $webphoto_gallery_v ) {
	$webphoto_gallery_key = is_string( $webphoto_gallery_k ) ? $webphoto_gallery_k : (string) $webphoto_gallery_v;
	delete_transient( $webphoto_gallery_key );
	delete_transient( $webphoto_gallery_key . '_ok' );
}
wp_clear_scheduled_hook( 'webphoto_gallery_refresh' );
delete_option( 'webphoto_gallery_cache_keys' );
delete_option( 'webphoto_gallery_server' );
delete_option( 'webphoto_gallery_internal' );
delete_option( 'webphoto_gallery_api_key' );
delete_option( 'webphoto_gallery_cache_minutes' );
delete_site_transient( 'webphoto_gallery_release' );
// Cached "what kind of key is this" answers.
global $wpdb;
$wpdb->query( "DELETE FROM {$wpdb->options} WHERE option_name LIKE '\\_transient\\_webphoto\\_gallery\\_kscope\\_%' OR option_name LIKE '\\_transient\\_timeout\\_webphoto\\_gallery\\_kscope\\_%'" ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery
