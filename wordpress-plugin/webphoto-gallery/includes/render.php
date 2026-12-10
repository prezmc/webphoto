<?php
/**
 * HTML for the [webphoto] / [webphoto_galleries] shortcodes and the WebPhoto Gallery block.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

function webphoto_gallery_bool( $value, $default = true ) {
	if ( is_bool( $value ) ) {
		return $value;
	}
	$value = strtolower( trim( (string) $value ) );
	if ( '' === $value ) {
		return $default;
	}
	return ! in_array( $value, array( '0', 'no', 'false', 'off', 'hide' ), true );
}

/** A problem only editors should see; visitors get nothing (or the fallback HTML). */
function webphoto_gallery_notice( $message, $fallback = '' ) {
	if ( current_user_can( 'edit_posts' ) ) {
		return '<div class="webphoto-notice" role="note"><strong>' . esc_html__( 'WebPhoto Gallery:', 'webphoto-gallery' ) . '</strong> ' . esc_html( $message ) . '</div>' . $fallback;
	}
	return $fallback;
}

function webphoto_gallery_format_date( $ms ) {
	if ( ! is_numeric( $ms ) ) {
		return '';
	}
	return wp_date( get_option( 'date_format' ), (int) floor( $ms / 1000 ) );
}

function webphoto_gallery_shortcode( $atts ) {
	$atts = shortcode_atts(
		array(
			'gallery'     => '',
			'photos'      => '',
			'order'       => 'album',
			'columns'     => 4,
			'size'        => 'full',
			'layout'      => 'grid',
			'align'       => '',
			'shape'       => '',
			'spacing'     => 'normal',
			'limit'       => 0,
			'title'       => 'no', // Just the photos unless asked: title="yes" adds the album's name,
			'description' => 'no', // description="yes" its description.
			'captions'    => 'yes',
			'dates'       => 'no',
			'link'        => 'lightbox',
			'framing'     => '',
		),
		$atts,
		'webphoto'
	);
	return webphoto_gallery_render_album( $atts );
}

function webphoto_gallery_block_render( $attributes ) {
	$a    = is_array( $attributes ) ? $attributes : array();
	$atts = array(
		'gallery'     => isset( $a['gallery'] ) ? $a['gallery'] : '',
		'photos'      => isset( $a['photos'] ) && is_array( $a['photos'] ) ? implode( ',', $a['photos'] ) : '',
		'order'       => isset( $a['order'] ) ? $a['order'] : 'album',
		'columns'     => isset( $a['columns'] ) ? $a['columns'] : 4,
		'size'        => isset( $a['size'] ) ? $a['size'] : 'full',
		'layout'      => isset( $a['layout'] ) ? $a['layout'] : 'grid',
		'align'       => isset( $a['align'] ) ? $a['align'] : '',
		'shape'       => isset( $a['shape'] ) ? $a['shape'] : '',
		'spacing'     => isset( $a['spacing'] ) ? $a['spacing'] : 'normal',
		'limit'       => isset( $a['limit'] ) ? $a['limit'] : 0,
		'title'       => isset( $a['showTitle'] ) ? $a['showTitle'] : false,
		'description' => isset( $a['showDescription'] ) ? $a['showDescription'] : false,
		'captions'    => isset( $a['showCaptions'] ) ? $a['showCaptions'] : true,
		'dates'       => isset( $a['showDates'] ) ? $a['showDates'] : false,
		'link'        => isset( $a['link'] ) ? $a['link'] : 'lightbox',
		'framing'     => isset( $a['framing'] ) ? $a['framing'] : '',
	);
	if ( '' === trim( (string) $atts['gallery'] ) ) {
		return webphoto_gallery_notice( __( 'Choose a gallery in the block settings.', 'webphoto-gallery' ) );
	}
	// The gallery itself is the block's wrapper, so the block's alignment and margins apply to it directly.
	$html = webphoto_gallery_render_album( $atts, true );
	if ( function_exists( 'get_block_wrapper_attributes' ) && '' !== $html && ! preg_match( '~^<div [^>]*data-webphoto-lightbox=~', $html ) ) {
		return '<div ' . get_block_wrapper_attributes() . '>' . $html . '</div>'; // Notices and the password card.
	}
	return $html;
}

/**
 * Per-photo framing from the picker: "id:x,y,zoom;…" with x and y the focal point in percent
 * (0–100, like CSS object-position) and zoom 1–4. Returns id => array( x, y, zoom ).
 */
function webphoto_gallery_parse_framing( $value ) {
	$out = array();
	foreach ( explode( ';', (string) $value ) as $part ) {
		if ( ! preg_match( '~^\s*([A-Za-z0-9_-]{1,64}):(\d{1,3}(?:\.\d+)?),(\d{1,3}(?:\.\d+)?),(\d(?:\.\d+)?)\s*$~', $part, $m ) ) {
			continue;
		}
		$x = (float) $m[2];
		$y = (float) $m[3];
		$z = (float) $m[4];
		if ( $x <= 100 && $y <= 100 && $z >= 1 && $z <= 4 ) {
			$out[ $m[1] ] = array( $x, $y, $z );
		}
		if ( count( $out ) >= 500 ) {
			break;
		}
	}
	return $out;
}

/** Framing from WebPhoto's album JSON (coverFrame: x, y 0–1, zoom) as array( x%, y%, zoom ), or null. */
function webphoto_gallery_cover_frame( $album ) {
	$f = isset( $album['coverFrame'] ) && is_array( $album['coverFrame'] ) ? $album['coverFrame'] : null;
	if ( ! $f || ! isset( $f['x'], $f['y'], $f['zoom'] ) || ! is_numeric( $f['x'] ) || ! is_numeric( $f['y'] ) || ! is_numeric( $f['zoom'] ) ) {
		return null;
	}
	return array( max( 0, min( 100, $f['x'] * 100 ) ), max( 0, min( 100, $f['y'] * 100 ) ), max( 1, min( 4, (float) $f['zoom'] ) ) );
}

/** class and style attributes that frame an object-fit: cover image (see .webphoto-framed in gallery.css). */
function webphoto_gallery_frame_attrs( $frame ) {
	if ( ! $frame ) {
		return '';
	}
	return ' class="webphoto-framed" style="' . esc_attr( sprintf( '--wpf-x:%s%%;--wpf-y:%s%%;--wpf-z:%s', round( $frame[0], 2 ), round( $frame[1], 2 ), round( $frame[2], 3 ) ) ) . '"';
}

/**
 * A whole album's photos in the chosen order. WebPhoto sends them in the album's own order:
 * as arranged by hand when the album has a custom order, otherwise oldest first.
 * "album" keeps that order; "oldest"/"newest" sort by date. When the album hides its dates
 * there's nothing to sort by, so an album that isn't hand-arranged is reversed for "newest"
 * and a hand-arranged one stays as arranged.
 */
function webphoto_gallery_order_photos( $photos, $order, $custom ) {
	if ( ! in_array( $order, array( 'oldest', 'newest' ), true ) || count( $photos ) < 2 ) {
		return $photos;
	}
	$dated = true;
	foreach ( $photos as $p ) {
		if ( ! isset( $p['takenAt'] ) || ! is_numeric( $p['takenAt'] ) ) {
			$dated = false;
			break;
		}
	}
	if ( ! $dated ) {
		return ( 'newest' === $order && ! $custom ) ? array_reverse( $photos ) : $photos;
	}
	$dir = 'newest' === $order ? -1 : 1;
	usort( $photos, function ( $a, $b ) use ( $dir ) {
		$c = $a['takenAt'] <=> $b['takenAt'];
		if ( 0 === $c ) {
			$c = strcmp( (string) ( isset( $a['id'] ) ? $a['id'] : '' ), (string) ( isset( $b['id'] ) ? $b['id'] : '' ) );
		}
		return $c * $dir;
	} );
	return $photos;
}

/**
 * @param array $atts     Shortcode-style options.
 * @param bool  $as_block The gallery is a block's outer element (takes the block's classes and styles).
 */
function webphoto_gallery_render_album( $atts, $as_block = false ) {
	if ( '' === webphoto_gallery_public_url() ) {
		return webphoto_gallery_notice( __( 'Set the WebPhoto server address in Settings → WebPhoto Gallery.', 'webphoto-gallery' ) );
	}

	$columns = max( 1, min( 8, (int) $atts['columns'] ) );
	$layout  = in_array( $atts['layout'], array( 'grid', 'masonry', 'mosaic', 'slideshow', 'column' ), true ) ? $atts['layout'] : 'grid';
	if ( 'mosaic' === $layout ) {
		$columns = max( 3, $columns ); // One big photo needs room beside it.
	} elseif ( 'column' === $layout ) {
		$columns = 1; // One photo under another, each whole.
	}
	$align   = isset( $atts['align'] ) && in_array( $atts['align'], array( 'left', 'center', 'right', 'wide', 'full' ), true ) ? $atts['align'] : '';
	$shapes  = array(
		'square'    => '1 / 1',
		'landscape' => '3 / 2',
		'portrait'  => '2 / 3',
		'wide'      => '16 / 9',
	);
	$shape   = isset( $atts['shape'], $shapes[ $atts['shape'] ] ) ? $shapes[ $atts['shape'] ] : '';
	$gaps    = array(
		'none'  => '0px',
		'small' => '3px',
		'large' => '16px',
	);
	$gap     = isset( $atts['spacing'], $gaps[ $atts['spacing'] ] ) ? $gaps[ $atts['spacing'] ] : '';
	$tile    = webphoto_gallery_tile_width( isset( $atts['size'] ) ? $atts['size'] : 'full' );
	$limit   = max( 0, (int) $atts['limit'] );
	$link    = in_array( $atts['link'], array( 'lightbox', 'webphoto', 'none' ), true ) ? $atts['link'] : 'lightbox';

	$data = webphoto_gallery_load_album( $atts['gallery'] );

	if ( $data['needPassword'] ) {
		$url   = webphoto_gallery_album_page_url( $data['token'] );
		$title = '' !== $data['title'] ? $data['title'] : __( 'Photo album', 'webphoto-gallery' );
		$card  = '<div class="webphoto-locked"><span class="webphoto-locked__title">' . esc_html( $title ) . '</span> '
			. '<a href="' . esc_url( $url ) . '" target="_blank" rel="noopener">' . esc_html__( 'This album is password protected. Open it on WebPhoto', 'webphoto-gallery' ) . '</a></div>';
		return webphoto_gallery_notice( __( 'This album has a password, so its photos can\'t be shown here. Visitors see a link instead.', 'webphoto-gallery' ), $card );
	}
	if ( $data['error'] ) {
		return webphoto_gallery_notice( $data['error'] );
	}

	$album  = $data['album'];
	$token  = $data['token'];
	$photos = $data['photos'];
	// Hand-picked photos, in the order they were picked. Photos later removed from the album just drop out.
	// Framing (pan and zoom) chosen in the picker, for layouts that cut photos to a shape.
	$framing = in_array( $layout, array( 'grid', 'mosaic', 'slideshow' ), true ) ? webphoto_gallery_parse_framing( isset( $atts['framing'] ) ? $atts['framing'] : '' ) : array();
	$picked = array_values( array_filter( array_map( 'trim', explode( ',', (string) ( isset( $atts['photos'] ) ? $atts['photos'] : '' ) ) ), function ( $id ) {
		return '' !== $id && preg_match( '~^[A-Za-z0-9_-]+$~', $id );
	} ) );
	if ( ! $picked ) {
		$photos = webphoto_gallery_order_photos( $photos, isset( $atts['order'] ) ? (string) $atts['order'] : 'album', ! empty( $album['customOrder'] ) );
	}
	if ( $picked ) {
		$by_id = array();
		foreach ( $photos as $p ) {
			if ( isset( $p['id'] ) ) {
				$by_id[ (string) $p['id'] ] = $p;
			}
		}
		$photos = array();
		foreach ( $picked as $id ) {
			if ( isset( $by_id[ $id ] ) ) {
				$photos[] = $by_id[ $id ];
			}
		}
		if ( ! $photos ) {
			return webphoto_gallery_notice( __( 'None of the chosen photos are in this album any more. Choose photos again.', 'webphoto-gallery' ) );
		}
	}
	$total  = count( $photos );
	if ( $limit > 0 ) {
		$photos = array_slice( $photos, 0, $limit );
	}
	$meta        = isset( $album['shareMeta'] ) && is_array( $album['shareMeta'] ) ? $album['shareMeta'] : array();
	$page_url    = webphoto_gallery_album_page_url( $token, isset( $album['slug'] ) ? $album['slug'] : null );
	$can_dl      = ! empty( $album['allowDownload'] );
	// Dates only when asked for (dates="yes"), and never when the album hides them.
	$show_dates  = ! empty( $meta['date'] ) && webphoto_gallery_bool( isset( $atts['dates'] ) ? $atts['dates'] : 'no', false );
	$show_title  = webphoto_gallery_bool( $atts['title'], false );
	$show_caps   = ! empty( $meta['caption'] ) && webphoto_gallery_bool( $atts['captions'] );
	$show_names  = ! empty( $meta['filename'] );

	wp_enqueue_style( 'webphoto-gallery' );
	if ( 'lightbox' === $link || 'slideshow' === $layout ) {
		wp_enqueue_script( 'webphoto-gallery' );
	}

	$style = '--webphoto-columns:' . (int) $columns
		. ( $tile ? ';--webphoto-tile:' . (int) $tile . 'px' : '' )
		. ( '' !== $shape ? ';--webphoto-shape:' . $shape : '' )
		. ( '' !== $gap ? ';--webphoto-gap:' . $gap : '' );
	$class = 'webphoto-gallery webphoto-gallery--' . $layout . ( $tile ? ' webphoto-gallery--sized' : '' )
		. ( '' !== $align ? ' webphoto-gallery--align-' . $align . ' align' . $align : '' );
	if ( $as_block && function_exists( 'get_block_wrapper_attributes' ) ) {
		// The block's own alignment class comes from WordPress; ours sits beside it.
		$attrs = get_block_wrapper_attributes( array( 'class' => $class, 'style' => $style ) );
	} else {
		$attrs = 'class="' . esc_attr( $class ) . '" style="' . esc_attr( $style ) . '"';
	}
	$html = '<div ' . $attrs . ' data-webphoto-lightbox="' . ( 'lightbox' === $link ? '1' : '0' ) . '">';

	$head = '';
	if ( $show_title && ! empty( $album['title'] ) ) {
		$head .= '<h3 class="webphoto-gallery__title"><a href="' . esc_url( $page_url ) . '" target="_blank" rel="noopener">' . esc_html( $album['title'] ) . '</a></h3>';
	}
	$range = '';
	if ( $show_dates && ! empty( $album['firstAt'] ) && ! empty( $album['lastAt'] ) ) {
		$first = webphoto_gallery_format_date( $album['firstAt'] );
		$last  = webphoto_gallery_format_date( $album['lastAt'] );
		$range = $first === $last ? $first : $first . ' – ' . $last;
	}
	// Under the title: the number of photos, and the dates if they're shown.
	$bits = array();
	if ( '' !== $range ) {
		$bits[] = '<span>' . esc_html( $range ) . '</span>';
	}
	if ( '' !== $head ) {
		/* translators: %s: number of photos and videos */
		$bits[] = '<span>' . esc_html( sprintf( _n( '%s item', '%s items', $total, 'webphoto-gallery' ), number_format_i18n( $total ) ) ) . '</span>';
	}
	if ( $bits ) {
		$head .= '<p class="webphoto-gallery__meta">' . implode( ' · ', $bits ) . '</p>';
	}
	if ( webphoto_gallery_bool( $atts['description'], false ) && ! empty( $album['description'] ) ) {
		$head .= '<div class="webphoto-gallery__description">' . wpautop( esc_html( $album['description'] ) ) . '</div>';
	}
	if ( '' !== $head ) {
		$html .= '<div class="webphoto-gallery__head">' . $head . '</div>';
	}

	$html .= 'slideshow' === $layout
		? '<ul class="webphoto-gallery__grid" tabindex="0" aria-label="' . esc_attr__( 'Photos (scroll sideways for more)', 'webphoto-gallery' ) . '">'
		: '<ul class="webphoto-gallery__grid">';
	foreach ( $photos as $p ) {
		if ( ! isset( $p['id'] ) ) {
			continue;
		}
		$is_video = isset( $p['type'] ) && 'video' === $p['type'];
		$caption  = $show_caps && ! empty( $p['description'] ) ? (string) $p['description'] : '';
		$date     = $show_dates && ! empty( $p['takenAt'] ) ? webphoto_gallery_format_date( $p['takenAt'] ) : '';
		$name     = $show_names && ! empty( $p['filename'] ) ? (string) $p['filename'] : '';
		$alt      = '' !== $caption ? $caption : ( '' !== $name ? $name : ( $album['title'] ?? '' ) );
		$w        = isset( $p['width'] ) ? (int) $p['width'] : 0;
		$h        = isset( $p['height'] ) ? (int) $p['height'] : 0;

		$frame    = $picked && isset( $framing[ (string) $p['id'] ] ) ? $framing[ (string) $p['id'] ] : null;

		$img = '<img src="' . esc_url( webphoto_gallery_photo_url( $token, $p, 'thumb' ) ) . '" alt="' . esc_attr( $alt ) . '" loading="lazy" decoding="async"' . WEBPHOTO_GALLERY_REFERRER . webphoto_gallery_frame_attrs( $frame );
		if ( $w > 0 && $h > 0 ) {
			$img .= ' width="' . $w . '" height="' . $h . '"' . webphoto_gallery_srcset( $token, $p, $w, $h, $columns, $tile, ! in_array( $layout, array( 'masonry', 'column' ), true ), $frame ? $frame[2] : 1 );
		}
		$img .= '>';
		if ( $is_video ) {
			$img .= '<span class="webphoto-gallery__play" aria-hidden="true"></span>';
		}

		$item = '<li class="webphoto-gallery__item">';
		if ( 'none' === $link ) {
			$item .= $img;
		} else {
			if ( 'webphoto' === $link ) {
				$href  = $page_url;
				$attrs = ' target="_blank" rel="noopener"';
			} else {
				$href  = webphoto_gallery_photo_url( $token, $p, $is_video ? 'video' : 'preview' );
				$attrs = ' data-type="' . ( $is_video ? 'video' : 'photo' ) . '"';
				$attrs .= ' data-seen="' . esc_url( webphoto_gallery_photo_url( $token, $p, 'seen' ) ) . '"';
				if ( '' !== $caption ) {
					$attrs .= ' data-caption="' . esc_attr( $caption ) . '"';
				}
				if ( '' !== $date ) {
					$attrs .= ' data-date="' . esc_attr( $date ) . '"';
				}
				if ( '' !== $name ) {
					$attrs .= ' data-filename="' . esc_attr( $name ) . '"';
				}
				if ( $can_dl ) {
					$attrs .= ' data-download="' . esc_url( webphoto_gallery_photo_url( $token, $p, 'original' ) ) . '"';
				}
				if ( $is_video ) {
					$attrs .= ' data-poster="' . esc_url( webphoto_gallery_photo_url( $token, $p, 'preview' ) ) . '"';
				}
			}
			$item .= '<a class="webphoto-gallery__link" href="' . esc_url( $href ) . '"' . $attrs . '>' . $img . '</a>';
		}
		if ( '' !== $caption ) {
			$item .= '<span class="webphoto-gallery__caption">' . esc_html( $caption ) . '</span>';
		}
		$item .= '</li>';
		$html .= $item;
	}
	$html .= '</ul>';

	if ( $limit > 0 && $total > $limit ) {
		$html .= '<p class="webphoto-gallery__more"><a href="' . esc_url( $page_url ) . '" target="_blank" rel="noopener">'
			/* translators: %s: number of photos and videos */
			. esc_html( sprintf( _n( 'See all %s item on WebPhoto', 'See all %s items on WebPhoto', $total, 'webphoto-gallery' ), number_format_i18n( $total ) ) ) . '</a></p>';
	}
	$html .= '</div>';
	return $html;
}

/** [webphoto_galleries] — the server's public galleries as cards that link to WebPhoto. */
function webphoto_gallery_list_shortcode( $atts ) {
	$atts = shortcode_atts(
		array(
			'columns' => 3,
			'limit'   => 0,
		),
		$atts,
		'webphoto_galleries'
	);
	if ( '' === webphoto_gallery_public_url() ) {
		return webphoto_gallery_notice( __( 'Set the WebPhoto server address in Settings → WebPhoto Gallery.', 'webphoto-gallery' ) );
	}
	$res = webphoto_gallery_get( '/explore' );
	if ( $res['error'] ) {
		return webphoto_gallery_notice( $res['error'] );
	}
	$albums = isset( $res['body']['albums'] ) && is_array( $res['body']['albums'] ) ? $res['body']['albums'] : array();
	// Password-protected galleries have no viewable cover and can't be shown here.
	$albums = array_values( array_filter( $albums, function ( $a ) {
		return empty( $a['locked'] ) && ! empty( $a['token'] ) && preg_match( '~^[A-Za-z0-9_-]+$~', (string) $a['token'] );
	} ) );
	$limit = max( 0, (int) $atts['limit'] );
	if ( $limit > 0 ) {
		$albums = array_slice( $albums, 0, $limit );
	}
	if ( ! $albums ) {
		return webphoto_gallery_notice( __( 'There are no public galleries on this WebPhoto server yet.', 'webphoto-gallery' ) );
	}

	wp_enqueue_style( 'webphoto-gallery' );
	$columns = max( 1, min( 6, (int) $atts['columns'] ) );
	$html    = '<ul class="webphoto-albums" style="--webphoto-columns:' . (int) $columns . '">';
	foreach ( $albums as $a ) {
		$url   = webphoto_gallery_album_page_url( $a['token'], isset( $a['slug'] ) ? $a['slug'] : null );
		$html .= '<li class="webphoto-albums__item"><a href="' . esc_url( $url ) . '" target="_blank" rel="noopener">';
		if ( ! empty( $a['cover']['id'] ) ) {
			// The cover as framed in WebPhoto; a zoomed-in cover needs the larger image to stay sharp.
			$frame  = webphoto_gallery_cover_frame( $a );
			$html  .= '<span class="webphoto-albums__cover"><img src="' . esc_url( webphoto_gallery_photo_url( $a['token'], $a['cover'], $frame && $frame[2] >= 1.25 ? 'card-preview' : 'card' ) ) . '" alt="" loading="lazy" decoding="async"' . webphoto_gallery_frame_attrs( $frame ) . '></span>';
		} else {
			$html .= '<span class="webphoto-albums__cover webphoto-albums__blank" aria-hidden="true"></span>';
		}
		$html .= '<span class="webphoto-albums__title">' . esc_html( isset( $a['title'] ) ? $a['title'] : '' ) . '</span>';
		$count = isset( $a['count'] ) ? (int) $a['count'] : 0;
		/* translators: %s: number of photos and videos */
		$html .= '<span class="webphoto-albums__count">' . esc_html( sprintf( _n( '%s item', '%s items', $count, 'webphoto-gallery' ), number_format_i18n( $count ) ) ) . '</span>';
		$html .= '</a></li>';
	}
	$html .= '</ul>';
	return $html;
}

/** Photo size choices: the widest a photo appears, in CSS pixels (0 = fill the width). */
function webphoto_gallery_tile_width( $size ) {
	$sizes = array(
		'small'  => 150,
		'medium' => 300,
		'large'  => 600,
	);
	return isset( $sizes[ $size ] ) ? $sizes[ $size ] : 0;
}

/**
 * srcset/sizes so the browser picks WebPhoto's small image for small tiles and the sharper,
 * bigger one only when a photo is shown large. Sizes follow WebPhoto's own images
 * (thumb fits 720x480, preview fits 2048x2048, never enlarged).
 */
function webphoto_gallery_srcset( $token, $photo, $w, $h, $columns, $tile, $square, $zoom = 1 ) {
	$thumb_w   = (int) round( $w * min( 1, 720 / $w, 480 / $h ) );
	$preview_w = (int) round( $w * min( 1, 2048 / max( $w, $h ) ) );
	if ( $preview_w <= $thumb_w * 1.2 ) {
		return '';
	}
	// A square tile crops a wide photo from its middle, so the image is drawn wider than the tile.
	// A zoomed-in photo (framing from the picker) is drawn bigger still.
	$stretch = ( $square ? max( 1, $w / $h ) : 1 ) * max( 1, (float) $zoom );
	$cols    = max( 1, (int) $columns );
	if ( $tile ) {
		$wide  = $cols * $tile;
		$sizes = '(max-width: ' . $wide . 'px) ' . round( 100 * $stretch / $cols ) . 'vw, ' . round( $tile * $stretch ) . 'px';
	} else {
		// Fill the width: the content column is rarely wider than about 1000px.
		$sizes = '(max-width: 480px) ' . round( 100 * $stretch / min( $cols, 2 ) ) . 'vw, (max-width: 782px) ' . round( 100 * $stretch / min( $cols, 3 ) ) . 'vw, ' . round( 1000 * $stretch / $cols ) . 'px';
	}
	return ' srcset="' . esc_attr( webphoto_gallery_photo_url( $token, $photo, 'thumb' ) . ' ' . $thumb_w . 'w, ' . webphoto_gallery_photo_url( $token, $photo, 'preview' ) . ' ' . $preview_w . 'w' ) . '"'
		. ' sizes="' . esc_attr( $sizes ) . '"';
}
