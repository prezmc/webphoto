<?php
/**
 * Plugin Name:       WebPhoto Gallery
 * Description:       Show public and link-shared WebPhoto albums on your site as a photo grid with a lightbox. Shortcodes [webphoto] and [webphoto_galleries], and a block.
 * Version:           1.11.0
 * Requires at least: 6.1
 * Requires PHP:      7.4
 * Author:            WebPhoto
 * License:           GPL-2.0-or-later
 * License URI:       https://www.gnu.org/licenses/gpl-2.0.html
 * Text Domain:       webphoto-gallery
 * Update URI:        https://github.com/prezmc/webphoto
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

define( 'WEBPHOTO_GALLERY_VERSION', '1.11.0' );
// Photos tell your WebPhoto server which page showed them (the path, never the query string),
// so its Analytics can list the pages. Browsers otherwise send only the site's address.
define( 'WEBPHOTO_GALLERY_REFERRER', ' referrerpolicy="no-referrer-when-downgrade"' );
define( 'WEBPHOTO_GALLERY_FILE', __FILE__ );
define( 'WEBPHOTO_GALLERY_DIR', plugin_dir_path( __FILE__ ) );
define( 'WEBPHOTO_GALLERY_URL', plugin_dir_url( __FILE__ ) );

require_once WEBPHOTO_GALLERY_DIR . 'includes/api.php';
require_once WEBPHOTO_GALLERY_DIR . 'includes/render.php';
require_once WEBPHOTO_GALLERY_DIR . 'includes/settings.php';
require_once WEBPHOTO_GALLERY_DIR . 'includes/rest.php';
require_once WEBPHOTO_GALLERY_DIR . 'includes/classic.php';
require_once WEBPHOTO_GALLERY_DIR . 'includes/updater.php';

add_action( 'init', 'webphoto_gallery_init' );

function webphoto_gallery_init() {
	wp_register_style( 'webphoto-gallery', WEBPHOTO_GALLERY_URL . 'assets/gallery.css', array(), WEBPHOTO_GALLERY_VERSION );
	wp_register_script( 'webphoto-gallery', WEBPHOTO_GALLERY_URL . 'assets/gallery.js', array(), WEBPHOTO_GALLERY_VERSION, array( 'in_footer' => true, 'strategy' => 'defer' ) );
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

	// The picker dialog, shared by the block and the classic editor's "Add WebPhoto" button. Editor only.
	if ( is_admin() ) {
		wp_register_style( 'webphoto-gallery-picker', WEBPHOTO_GALLERY_URL . 'assets/picker.css', array(), WEBPHOTO_GALLERY_VERSION );
		wp_register_script( 'webphoto-gallery-picker', WEBPHOTO_GALLERY_URL . 'assets/picker.js', array( 'wp-api-fetch' ), WEBPHOTO_GALLERY_VERSION, true );
		wp_localize_script( 'webphoto-gallery-picker', 'webphotoGalleryPicker', webphoto_gallery_picker_strings() );
	}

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

function webphoto_gallery_picker_strings() {
	return array(
		'title'            => __( 'Add photos from WebPhoto', 'webphoto-gallery' ),
		'back'             => __( 'All albums', 'webphoto-gallery' ),
		'close'            => __( 'Close', 'webphoto-gallery' ),
		'cancel'           => __( 'Cancel', 'webphoto-gallery' ),
		'loading'          => __( 'Loading…', 'webphoto-gallery' ),
		'retry'            => __( 'Try again', 'webphoto-gallery' ),
		'failed'           => __( 'Couldn’t reach WebPhoto.', 'webphoto-gallery' ),
		'openSettings'     => __( 'Open WebPhoto Gallery settings', 'webphoto-gallery' ),
		'notConfigured'    => __( 'Connect WordPress to your WebPhoto server first. It only takes a moment.', 'webphoto-gallery' ),
		'search'           => __( 'Search albums', 'webphoto-gallery' ),
		'tabPublic'        => __( 'Public galleries', 'webphoto-gallery' ),
		'tabShared'        => __( 'Shared by link', 'webphoto-gallery' ),
		'pastePlaceholder' => __( 'Or paste a WebPhoto album link', 'webphoto-gallery' ),
		'pasteLabel'       => __( 'WebPhoto album link', 'webphoto-gallery' ),
		'open'             => __( 'Open', 'webphoto-gallery' ),
		'sharedNote'       => __( 'This album is shared by link, so anyone who sees these photos on your site could open the whole album. To show only a few photos, put them in an album of their own in WebPhoto.', 'webphoto-gallery' ),
		'connectHint'      => __( 'To pick albums you’ve shared by link, connect your WebPhoto account in the plugin settings. It takes a minute.', 'webphoto-gallery' ),
		'noMatch'          => __( 'No albums match.', 'webphoto-gallery' ),
		'noShared'         => __( 'No albums are shared by link yet. In WebPhoto, open an album and choose Share.', 'webphoto-gallery' ),
		'noPublic'         => __( 'No public galleries yet. In WebPhoto, open an album, choose Share and make it public.', 'webphoto-gallery' ),
		/* translators: %1$s: number of photos */
		'onePhoto'         => __( '%1$s photo', 'webphoto-gallery' ),
		/* translators: %1$s: number of photos */
		'manyPhotos'       => __( '%1$s photos', 'webphoto-gallery' ),
		'locked'           => __( 'Password protected', 'webphoto-gallery' ),
		'lockedHelp'       => __( 'This album has a password, so it can’t be shown on your site.', 'webphoto-gallery' ),
		'showWhat'         => __( 'What to show', 'webphoto-gallery' ),
		'wholeAlbum'       => __( 'Whole album', 'webphoto-gallery' ),
		'choosePhotos'     => __( 'Choose photos', 'webphoto-gallery' ),
		'selectAll'        => __( 'Select all', 'webphoto-gallery' ),
		'clear'            => __( 'Clear', 'webphoto-gallery' ),
		'allHelp'          => __( 'Shows every photo in the album, in the order chosen on the right. Photos you add to it later in WebPhoto appear on your site by themselves.', 'webphoto-gallery' ),
		'pickHelp'         => __( 'Click photos in the order you want them shown. Click again to remove.', 'webphoto-gallery' ),
		'photo'            => __( 'Photo', 'webphoto-gallery' ),
		'addAlbum'         => __( 'Add album', 'webphoto-gallery' ),
		'sortBy'           => __( 'Sort', 'webphoto-gallery' ),
		'sortNewestPhotos' => __( 'Newest photos', 'webphoto-gallery' ),
		'sortOldestPhotos' => __( 'Oldest photos', 'webphoto-gallery' ),
		'sortRecent'       => __( 'Recently updated', 'webphoto-gallery' ),
		'sortTitle'        => __( 'Title A–Z', 'webphoto-gallery' ),
		'sortCount'        => __( 'Most photos', 'webphoto-gallery' ),
		'sortNewest'       => __( 'Newest first', 'webphoto-gallery' ),
		'sortAlbumOrder'   => __( 'Album order', 'webphoto-gallery' ),
		'layoutAlign'      => __( 'Layout & alignment', 'webphoto-gallery' ),
		'layout'           => __( 'Layout', 'webphoto-gallery' ),
		'layoutGrid'       => __( 'Grid', 'webphoto-gallery' ),
		'layoutMosaic'     => __( 'Featured (one big photo)', 'webphoto-gallery' ),
		'layoutSlideshow'  => __( 'Slideshow', 'webphoto-gallery' ),
		'layoutColumn'     => __( 'Vertical column (whole photos)', 'webphoto-gallery' ),
		'layoutMasonry'    => __( 'Whole photos (masonry)', 'webphoto-gallery' ),
		'alignment'        => __( 'Alignment', 'webphoto-gallery' ),
		'alignNone'        => __( 'None', 'webphoto-gallery' ),
		'alignLeft'        => __( 'Left, text wraps around', 'webphoto-gallery' ),
		'alignCenter'      => __( 'Center', 'webphoto-gallery' ),
		'alignRight'       => __( 'Right, text wraps around', 'webphoto-gallery' ),
		'alignWide'        => __( 'Wide', 'webphoto-gallery' ),
		'alignFull'        => __( 'Full width', 'webphoto-gallery' ),
		'columns'          => __( 'Columns', 'webphoto-gallery' ),
		'perView'          => __( 'Photos at a time', 'webphoto-gallery' ),
		'photoShape'       => __( 'Photo shape', 'webphoto-gallery' ),
		'shapeDefault'     => __( 'Default', 'webphoto-gallery' ),
		'shapeSquare'      => __( 'Square', 'webphoto-gallery' ),
		'shapeLandscape'   => __( 'Landscape (3:2)', 'webphoto-gallery' ),
		'shapePortrait'    => __( 'Portrait (2:3)', 'webphoto-gallery' ),
		'shapeWide'        => __( 'Widescreen (16:9)', 'webphoto-gallery' ),
		'spacing'          => __( 'Space between photos', 'webphoto-gallery' ),
		'spacingNone'      => __( 'None', 'webphoto-gallery' ),
		'spacingSmall'     => __( 'Small', 'webphoto-gallery' ),
		'spacingNormal'    => __( 'Normal', 'webphoto-gallery' ),
		'spacingLarge'     => __( 'Large', 'webphoto-gallery' ),
		'dates'            => __( 'Dates', 'webphoto-gallery' ),
		'captions'         => __( 'Captions', 'webphoto-gallery' ),
		'albumTitle'       => __( 'Album title & description', 'webphoto-gallery' ),
		'datesHidden'      => __( 'Hidden', 'webphoto-gallery' ),
		'datesShown'       => __( 'Shown', 'webphoto-gallery' ),
		'photoSize'        => __( 'Photo size', 'webphoto-gallery' ),
		'sizeSmall'        => __( 'Small', 'webphoto-gallery' ),
		'sizeMedium'       => __( 'Medium', 'webphoto-gallery' ),
		'sizeLarge'        => __( 'Large', 'webphoto-gallery' ),
		'sizeFull'         => __( 'Fill the width', 'webphoto-gallery' ),
		'sortOldest'       => __( 'Oldest first', 'webphoto-gallery' ),
		/* translators: %1$s: number of photos */
		'addOne'           => __( 'Add %1$s photo', 'webphoto-gallery' ),
		/* translators: %1$s: number of photos */
		'addMany'          => __( 'Add %1$s photos', 'webphoto-gallery' ),
		'addNone'          => __( 'Choose some photos', 'webphoto-gallery' ),
		'order'            => __( 'Chosen photos, in order', 'webphoto-gallery' ),
		'dragHelp'         => __( 'Drag to change the order', 'webphoto-gallery' ),
		'trayHelp'         => __( 'Click to adjust the framing. Drag to change the order.', 'webphoto-gallery' ),
		'trayHelpOne'      => __( 'Click to adjust the framing.', 'webphoto-gallery' ),
		/* translators: %1$s: position of the photo among the chosen ones */
		'frameNth'         => __( 'Photo %1$s: adjust framing', 'webphoto-gallery' ),
		'framed'           => __( 'Framed', 'webphoto-gallery' ),
		'framePhoto'       => __( 'Frame photo', 'webphoto-gallery' ),
		'frameHint'        => __( 'Drag to move the photo. Zoom with the slider, the scroll wheel or a pinch.', 'webphoto-gallery' ),
		'frameHelpA11y'    => __( 'Photo framing. Drag, or use the arrow keys, to move the photo. Plus and minus zoom in and out.', 'webphoto-gallery' ),
		'frameLayoutNote'  => __( 'This layout shows whole photos, so framing is used only if you switch to Grid, Featured or Slideshow.', 'webphoto-gallery' ),
		'frameDone'        => __( 'Done', 'webphoto-gallery' ),
		'zoom'             => __( 'Zoom', 'webphoto-gallery' ),
		'zoomIn'           => __( 'Zoom in', 'webphoto-gallery' ),
		'zoomOut'          => __( 'Zoom out', 'webphoto-gallery' ),
		'reset'            => __( 'Reset', 'webphoto-gallery' ),
		'shape_square'     => __( 'Square', 'webphoto-gallery' ),
		'shape_landscape'  => __( 'Landscape', 'webphoto-gallery' ),
		'shape_portrait'   => __( 'Portrait', 'webphoto-gallery' ),
		'shape_wide'       => __( 'Wide', 'webphoto-gallery' ),
	);
}

add_action( 'wp_enqueue_scripts', 'webphoto_gallery_front_assets' );
add_action( 'wp_head', 'webphoto_gallery_preconnect', 2 );

/** Does the page being shown contain a WebPhoto gallery? (Posts and pages; widgets fall back to late loading.) */
function webphoto_gallery_page_has_gallery() {
	static $has = null;
	if ( null !== $has ) {
		return $has;
	}
	$has  = false;
	$post = is_singular() ? get_post() : null;
	if ( $post ) {
		$c   = (string) $post->post_content;
		$has = has_shortcode( $c, 'webphoto' ) || has_shortcode( $c, 'webphoto_galleries' ) || has_block( 'webphoto/gallery', $post );
	}
	return $has;
}

/** Load the gallery's small stylesheet in <head> on pages that use it, so it never flashes unstyled. Nothing loads on other pages. */
function webphoto_gallery_front_assets() {
	if ( webphoto_gallery_page_has_gallery() ) {
		wp_enqueue_style( 'webphoto-gallery' );
	}
}

/**
 * Let browsers connect to WebPhoto while the page is still loading, so photos start sooner.
 * Printed directly because WordPress's own resource hints drop the port (e.g. :8080).
 */
function webphoto_gallery_preconnect() {
	if ( is_admin() || ! webphoto_gallery_page_has_gallery() ) {
		return;
	}
	$p = wp_parse_url( webphoto_gallery_public_url() );
	if ( empty( $p['host'] ) || empty( $p['scheme'] ) ) {
		return;
	}
	$origin = $p['scheme'] . '://' . $p['host'] . ( isset( $p['port'] ) ? ':' . $p['port'] : '' );
	printf( "<link rel='preconnect' href='%s' />\n", esc_url( $origin ) );
}
