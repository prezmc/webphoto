/* Editor side of the WebPhoto Gallery block. Plain JS (no build step); the preview is rendered by PHP. */
( function ( wp ) {
	'use strict';
	var el = wp.element.createElement;
	var Fragment = wp.element.Fragment;
	var useState = wp.element.useState;
	var __ = wp.i18n.__;
	var sprintf = wp.i18n.sprintf;
	var _n = wp.i18n._n;
	var be = wp.blockEditor;
	var c = wp.components;
	var ServerSideRender = wp.serverSideRender;

	function sizeOptions() {
		return [
			{ label: __( 'Small', 'webphoto-gallery' ), value: 'small' },
			{ label: __( 'Medium', 'webphoto-gallery' ), value: 'medium' },
			{ label: __( 'Large', 'webphoto-gallery' ), value: 'large' },
			{ label: __( 'Fill the width', 'webphoto-gallery' ), value: 'full' },
		];
	}

	function pick( props, opts ) {
		var a = props.attributes;
		window.WebPhotoPicker.open( {
			gallery: opts && opts.browse ? '' : a.gallery,
			photos: a.photos || [],
			framing: a.framing || '',
			layout: a.layout,
			shape: a.shape,
			pick: !! ( opts && opts.pick ),
			order: a.order,
			onSelect: function ( r ) {
				props.setAttributes( { gallery: r.gallery, photos: r.photos, albumTitle: r.title, order: r.order, framing: r.framing || '' } );
			},
		} );
	}

	function Placeholder( props ) {
		var s = useState( '' );
		var link = s[ 0 ], setLink = s[ 1 ];
		return el(
			c.Placeholder,
			{
				icon: 'format-gallery',
				label: __( 'WebPhoto Gallery', 'webphoto-gallery' ),
				instructions: __( 'Show an album from your WebPhoto library, or just the photos you choose.', 'webphoto-gallery' ),
				className: 'webphoto-block-placeholder',
			},
			el( c.Button, { variant: 'primary', icon: 'format-gallery', onClick: function () { pick( props, { browse: true } ); } }, __( 'Choose from WebPhoto', 'webphoto-gallery' ) ),
			el( 'span', { className: 'webphoto-or' }, __( 'or paste an album link', 'webphoto-gallery' ) ),
			el(
				'form',
				{
					className: 'webphoto-block-paste',
					onSubmit: function ( e ) {
						e.preventDefault();
						if ( link.trim() ) {
							window.WebPhotoPicker.open( {
								gallery: link.trim(),
								onSelect: function ( r ) { props.setAttributes( { gallery: r.gallery, photos: r.photos, albumTitle: r.title, order: r.order, framing: r.framing || '' } ); },
							} );
						}
					},
				},
				el( c.TextControl, {
					value: link,
					placeholder: 'https://photos.example.com/g/summer-trip',
					onChange: setLink,
					__nextHasNoMarginBottom: true,
					'aria-label': __( 'WebPhoto album link', 'webphoto-gallery' ),
				} ),
				el( c.Button, { variant: 'secondary', type: 'submit' }, __( 'Open', 'webphoto-gallery' ) )
			)
		);
	}

	wp.blocks.registerBlockType( 'webphoto/gallery', {
		edit: function ( props ) {
			var a = props.attributes;
			var set = function ( key ) {
				return function ( value ) {
					var o = {};
					o[ key ] = value;
					props.setAttributes( o );
				};
			};
			var blockProps = be.useBlockProps();
			var n = ( a.photos || [] ).length;

			if ( ! a.gallery ) {
				return el( 'div', blockProps, el( Placeholder, props ) );
			}

			var toolbar = el(
				be.BlockControls,
				null,
				el(
					c.ToolbarGroup,
					null,
					el( c.ToolbarButton, { icon: 'format-gallery', label: __( 'Change album', 'webphoto-gallery' ), onClick: function () { pick( props, { browse: true } ); } }, __( 'Change album', 'webphoto-gallery' ) ),
					el( c.ToolbarButton, { icon: 'images-alt2', label: __( 'Choose photos', 'webphoto-gallery' ), onClick: function () { pick( props, { pick: true } ); } }, __( 'Choose photos', 'webphoto-gallery' ) )
				)
			);

			var framed = a.framing ? String( a.framing ).split( ';' ).filter( Boolean ).length : 0;
			var summary = n
				? sprintf( _n( '%d chosen photo', '%d chosen photos', n, 'webphoto-gallery' ), n )
					+ ( framed ? ' · ' + sprintf( _n( '%d framed', '%d framed', framed, 'webphoto-gallery' ), framed ) : '' )
				: __( 'Whole album, including photos added later', 'webphoto-gallery' );

			var controls = el(
				be.InspectorControls,
				null,
				el(
					c.PanelBody,
					{ title: __( 'Photos', 'webphoto-gallery' ) },
					el( 'div', { className: 'webphoto-block-summary' }, el( 'div', null, el( 'strong', null, a.albumTitle || __( 'WebPhoto album', 'webphoto-gallery' ) ), el( 'span', null, summary ) ) ),
					el(
						c.Flex,
						{ justify: 'flex-start', wrap: true },
						el( c.Button, { variant: 'secondary', onClick: function () { pick( props, { pick: true } ); } }, n ? __( 'Change photos', 'webphoto-gallery' ) : __( 'Choose photos', 'webphoto-gallery' ) ),
						n ? el( c.Button, { variant: 'tertiary', onClick: function () { props.setAttributes( { photos: [], framing: '' } ); } }, __( 'Show whole album', 'webphoto-gallery' ) ) : null,
						el( c.Button, { variant: 'tertiary', onClick: function () { pick( props, { browse: true } ); } }, __( 'Change album', 'webphoto-gallery' ) )
					)
				),
				el(
					c.PanelBody,
					{ title: __( 'Layout', 'webphoto-gallery' ) },
					el( c.SelectControl, {
						label: __( 'Layout', 'webphoto-gallery' ),
						value: a.layout,
						options: [
							{ label: __( 'Grid', 'webphoto-gallery' ), value: 'grid' },
							{ label: __( 'Featured (one big photo)', 'webphoto-gallery' ), value: 'mosaic' },
							{ label: __( 'Slideshow', 'webphoto-gallery' ), value: 'slideshow' },
							{ label: __( 'Whole photos (masonry)', 'webphoto-gallery' ), value: 'masonry' },
							{ label: __( 'Vertical column (whole photos)', 'webphoto-gallery' ), value: 'column' },
						],
						onChange: function ( v ) {
							var o = { layout: v };
							if ( v === 'slideshow' && a.layout !== 'slideshow' ) o.columns = 1;
							if ( v === 'mosaic' && a.columns < 3 ) o.columns = 3;
							if ( v !== 'slideshow' && a.layout === 'slideshow' && a.columns === 1 ) o.columns = 4;
							props.setAttributes( o );
						},
						help: __( 'Use the alignment buttons in the toolbar to place it left, center or right, with text flowing around it.', 'webphoto-gallery' ),
						__nextHasNoMarginBottom: true,
					} ),
					a.layout === 'column' ? null : el( c.RangeControl, {
						label: a.layout === 'slideshow' ? __( 'Photos at a time', 'webphoto-gallery' ) : __( 'Columns', 'webphoto-gallery' ),
						min: a.layout === 'mosaic' ? 3 : 1,
						max: a.layout === 'slideshow' ? 4 : 8,
						value: a.columns,
						onChange: set( 'columns' ),
						__nextHasNoMarginBottom: true,
					} ),
					el( c.SelectControl, {
						label: __( 'Photo size', 'webphoto-gallery' ),
						value: a.size || 'full',
						options: sizeOptions(),
						onChange: set( 'size' ),
						help: __( 'How big each photo appears. Bigger sizes load sharper images.', 'webphoto-gallery' ),
						__nextHasNoMarginBottom: true,
					} ),
					a.layout === 'masonry' || a.layout === 'column'
						? null
						: el( c.SelectControl, {
								label: __( 'Photo shape', 'webphoto-gallery' ),
								value: a.shape || '',
								options: [
									{ label: a.layout === 'slideshow' ? __( 'Landscape (default)', 'webphoto-gallery' ) : __( 'Square (default)', 'webphoto-gallery' ), value: '' },
									{ label: __( 'Square', 'webphoto-gallery' ), value: 'square' },
									{ label: __( 'Landscape (3:2)', 'webphoto-gallery' ), value: 'landscape' },
									{ label: __( 'Portrait (2:3)', 'webphoto-gallery' ), value: 'portrait' },
									{ label: __( 'Widescreen (16:9)', 'webphoto-gallery' ), value: 'wide' },
								],
								onChange: set( 'shape' ),
								__nextHasNoMarginBottom: true,
						  } ),
					el( c.SelectControl, {
						label: __( 'Space between photos', 'webphoto-gallery' ),
						value: a.spacing || 'normal',
						options: [
							{ label: __( 'None', 'webphoto-gallery' ), value: 'none' },
							{ label: __( 'Small', 'webphoto-gallery' ), value: 'small' },
							{ label: __( 'Normal', 'webphoto-gallery' ), value: 'normal' },
							{ label: __( 'Large', 'webphoto-gallery' ), value: 'large' },
						],
						onChange: set( 'spacing' ),
						__nextHasNoMarginBottom: true,
					} ),
					n
						? null
						: el( c.SelectControl, {
								label: __( 'Order', 'webphoto-gallery' ),
								value: a.order,
								options: [
									{ label: __( 'Album order', 'webphoto-gallery' ), value: 'album' },
									{ label: __( 'Oldest first', 'webphoto-gallery' ), value: 'oldest' },
									{ label: __( 'Newest first', 'webphoto-gallery' ), value: 'newest' },
								],
								help: __( 'Album order: as arranged in WebPhoto, or oldest first if it hasn\'t been arranged.', 'webphoto-gallery' ),
								onChange: set( 'order' ),
								__nextHasNoMarginBottom: true,
						  } ),
					n
						? null
						: el( c.RangeControl, {
								label: __( 'Show at most (0 = all)', 'webphoto-gallery' ),
								help: __( 'Extra photos are behind a “See all” link.', 'webphoto-gallery' ),
								min: 0,
								max: 200,
								value: a.limit,
								onChange: set( 'limit' ),
								__nextHasNoMarginBottom: true,
						  } ),
					el( c.SelectControl, {
						label: __( 'Clicking a photo', 'webphoto-gallery' ),
						value: a.link,
						options: [
							{ label: __( 'Opens it large (lightbox)', 'webphoto-gallery' ), value: 'lightbox' },
							{ label: __( 'Opens the album on WebPhoto', 'webphoto-gallery' ), value: 'webphoto' },
							{ label: __( 'Does nothing', 'webphoto-gallery' ), value: 'none' },
						],
						onChange: set( 'link' ),
						__nextHasNoMarginBottom: true,
					} )
				),
				el(
					c.PanelBody,
					{ title: __( 'Text', 'webphoto-gallery' ), initialOpen: false },
					el( c.ToggleControl, { label: __( 'Album title', 'webphoto-gallery' ), help: __( 'The album’s name from WebPhoto and how many photos it has, above the photos.', 'webphoto-gallery' ), checked: !! a.showTitle, onChange: set( 'showTitle' ), __nextHasNoMarginBottom: true } ),
					el( c.ToggleControl, { label: __( 'Album description', 'webphoto-gallery' ), checked: !! a.showDescription, onChange: set( 'showDescription' ), __nextHasNoMarginBottom: true } ),
					el( c.ToggleControl, {
						label: __( 'Dates', 'webphoto-gallery' ),
						help: __( 'When the photos were taken, under the title and in the large view. Only if the album shares dates in WebPhoto.', 'webphoto-gallery' ),
						checked: !! a.showDates,
						onChange: set( 'showDates' ),
						__nextHasNoMarginBottom: true,
					} ),
					el( c.ToggleControl, {
						label: __( 'Photo captions', 'webphoto-gallery' ),
						help: __( 'Only shown if the album shares captions in WebPhoto.', 'webphoto-gallery' ),
						checked: a.showCaptions,
						onChange: set( 'showCaptions' ),
						__nextHasNoMarginBottom: true,
					} )
				)
			);

			return el(
				'div',
				blockProps,
				toolbar,
				controls,
				el( c.Disabled, null, el( ServerSideRender, { block: 'webphoto/gallery', attributes: a } ) )
			);
		},
		save: function () {
			return null;
		},
	} );
} )( window.wp );
