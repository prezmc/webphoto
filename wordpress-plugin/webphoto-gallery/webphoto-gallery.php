<?php
/**
 * Plugin Name:       WebPhoto Gallery
 * Description:       Show public and link-shared WebPhoto albums on your site as a photo grid with a lightbox. Shortcodes [webphoto] and [webphoto_galleries], and a block.
 * Version:           1.0.0
 * Requires at least: 6.1
 * Requires PHP:      7.4
 * Author:            WebPhoto
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       webphoto-gallery
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'WEBPHOTO_GALLERY_VERSION', '1.0.0' );
define( 'WEBPHOTO_GALLERY_FILE', __FILE__ );
define( 'WEBPHOTO_GALLERY_DIR', plugin_dir_path( __FILE__ ) );
define( 'WEBPHOTO_GALLERY_URL', plugin_dir_url( __FILE__ ) );

require_once WEBPHOTO_GALLERY_DIR . 'includes/api.php';
require_once WEBPHOTO_GALLERY_DIR . 'includes/render.php';
require_once WEBPHOTO_GALLERY_DIR . 'includes/settings.php';

add_action( 'init', 'webphoto_gallery_init' );

function webphoto_gallery_init() {
	wp_register_style( 'webphoto-gallery', WEBPHOTO_GALLERY_URL . 'assets/gallery.css', array(), WEBPHOTO_GALLERY_VERSION );
	wp_register_script( 'webphoto-gallery', WEBPHOTO_GALLERY_URL . 'assets/gallery.js', array(), WEBPHOTO_GALLERY_VERSION, true );
	wp_localize_script(
		'webphoto-gallery',
		'webphotoGalleryL10n',
		array(
			'dialog'   => __( 'Photo viewer', 'webphoto-gallery' ),
			'close'    => __( 'Close', 'webphoto-gallery' ),
			'previous' => __( 'Previous photo', 'webphoto-gallery' ),
			'next'     => __( 'Next photo', 'webphoto-gallery' ),
			'download' => __( 'Download original', 'webphoto-gallery' ),
			/* translators: 1: photo number, 2: number of photos */
			'counter'  => __( '%1$s of %2$s', 'webphoto-gallery' ),
		)
	);

	add_shortcode( 'webphoto', 'webphoto_gallery_shortcode' );
	add_shortcode( 'webphoto_galleries', 'webphoto_gallery_list_shortcode' );

	register_block_type(
		WEBPHOTO_GALLERY_DIR . 'blocks/gallery',
		array( 'render_callback' => 'webphoto_gallery_block_render' )
	);
}

add_filter( 'plugin_action_links_' . plugin_basename( __FILE__ ), 'webphoto_gallery_action_links' );

function webphoto_gallery_action_links( $links ) {
	$url = admin_url( 'options-general.php?page=webphoto-gallery' );
	array_unshift( $links, '<a href="' . esc_url( $url ) . '">' . esc_html__( 'Settings', 'webphoto-gallery' ) . '</a>' );
	return $links;
}
