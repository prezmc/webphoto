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
	wp_enqueue_script( 'webphoto-gallery-classic', WEBPHOTO_GALLERY_URL . 'assets/classic.js', array( 'webphoto-gallery-picker', 'mce-view', 'shortcode', 'wp-api-fetch' ), WEBPHOTO_GALLERY_VERSION, true );
	wp_localize_script(
		'webphoto-gallery-classic',
		'webphotoGalleryClassic',
		array(
			'css'     => add_query_arg( 'ver', WEBPHOTO_GALLERY_VERSION, WEBPHOTO_GALLERY_URL . 'assets/gallery.css' ),
			'loading' => __( 'Loading photos from WebPhoto…', 'webphoto-gallery' ),
			'wide'    => current_theme_supports( 'align-wide' ) || ( function_exists( 'wp_is_block_theme' ) && wp_is_block_theme() ),
			'failed'  => __( 'Couldn’t load the preview. The gallery will still show on your site if WebPhoto is reachable.', 'webphoto-gallery' ),
		)
	);
	wp_enqueue_style( 'webphoto-gallery-picker' );
	wp_enqueue_style( 'webphoto-gallery-admin', WEBPHOTO_GALLERY_URL . 'assets/admin.css', array(), WEBPHOTO_GALLERY_VERSION );
	printf(
		'<button type="button" class="button webphoto-add-button" data-editor="%s"><span class="wp-media-buttons-icon" aria-hidden="true"></span> %s</button>',
		esc_attr( $editor_id ),
		esc_html__( 'Add WebPhoto', 'webphoto-gallery' )
	);
}

add_action( 'rest_api_init', 'webphoto_gallery_preview_route' );

/** Classic editor: the HTML shown in place of a [webphoto] or [webphoto_galleries] shortcode. */
function webphoto_gallery_preview_route() {
	register_rest_route(
		'webphoto-gallery/v1',
		'/preview',
		array(
			'methods'             => 'GET',
			'callback'            => 'webphoto_gallery_rest_preview',
			'permission_callback' => function () {
				return current_user_can( 'edit_posts' );
			},
			'args'                => array( 'text' => array( 'type' => 'string', 'required' => true ) ),
		)
	);
}

function webphoto_gallery_rest_preview( WP_REST_Request $req ) {
	$text = (string) $req['text'];
	if ( ! preg_match( '/' . get_shortcode_regex( array( 'webphoto', 'webphoto_galleries' ) ) . '/', $text, $m ) ) {
		return array( 'html' => '' );
	}
	$atts = shortcode_parse_atts( $m[3] );
	$atts = is_array( $atts ) ? $atts : array();
	if ( 'webphoto_galleries' === $m[2] ) {
		$html = webphoto_gallery_list_shortcode( $atts );
	} else {
		$atts['link'] = 'none'; // Nothing to click inside the editor.
		$html         = webphoto_gallery_shortcode( $atts );
	}
	return array( 'html' => $html );
}
