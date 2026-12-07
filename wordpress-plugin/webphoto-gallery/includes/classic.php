<?php
/**
 * Classic editor: an "Add WebPhoto" button beside "Add Media" that opens the picker
 * and inserts the shortcode for you.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

add_action( 'media_buttons', 'webphoto_gallery_media_button', 20 );

function webphoto_gallery_media_button( $editor_id ) {
	if ( ! current_user_can( 'edit_posts' ) ) {
		return;
	}
	wp_enqueue_script( 'webphoto-gallery-classic', WEBPHOTO_GALLERY_URL . 'assets/classic.js', array( 'webphoto-gallery-picker' ), WEBPHOTO_GALLERY_VERSION, true );
	wp_enqueue_style( 'webphoto-gallery-picker' );
	wp_enqueue_style( 'webphoto-gallery-admin', WEBPHOTO_GALLERY_URL . 'assets/admin.css', array(), WEBPHOTO_GALLERY_VERSION );
	printf(
		'<button type="button" class="button webphoto-add-button" data-editor="%s"><span class="dashicons dashicons-format-gallery" aria-hidden="true"></span> %s</button>',
		esc_attr( $editor_id ),
		esc_html__( 'Add WebPhoto', 'webphoto-gallery' )
	);
}
