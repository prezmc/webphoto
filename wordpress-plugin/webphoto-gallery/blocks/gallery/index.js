/* Editor side of the WebPhoto Gallery block. Plain JS (no build step); the preview is rendered by PHP. */
( function ( wp ) {
	'use strict';
	var el = wp.element.createElement;
	var __ = wp.i18n.__;
	var be = wp.blockEditor;
	var c = wp.components;
	var ServerSideRender = wp.serverSideRender;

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

			var controls = el(
				be.InspectorControls,
				null,
				el(
					c.PanelBody,
					{ title: __( 'Album', 'webphoto-gallery' ) },
					el( c.TextControl, {
						label: __( 'Gallery', 'webphoto-gallery' ),
						help: __( 'A public gallery name (the part after /g/), its link, or an album’s shared link (…/s/…).', 'webphoto-gallery' ),
						value: a.gallery,
						onChange: set( 'gallery' ),
					} ),
					el( c.ToggleControl, { label: __( 'Show title', 'webphoto-gallery' ), checked: a.showTitle, onChange: set( 'showTitle' ) } ),
					el( c.ToggleControl, { label: __( 'Show description', 'webphoto-gallery' ), checked: a.showDescription, onChange: set( 'showDescription' ) } ),
					el( c.ToggleControl, {
						label: __( 'Show captions', 'webphoto-gallery' ),
						help: __( 'Only if the album shares captions.', 'webphoto-gallery' ),
						checked: a.showCaptions,
						onChange: set( 'showCaptions' ),
					} )
				),
				el(
					c.PanelBody,
					{ title: __( 'Layout', 'webphoto-gallery' ) },
					el( c.RangeControl, { label: __( 'Columns', 'webphoto-gallery' ), min: 1, max: 8, value: a.columns, onChange: set( 'columns' ) } ),
					el( c.SelectControl, {
						label: __( 'Style', 'webphoto-gallery' ),
						value: a.layout,
						options: [
							{ label: __( 'Square grid', 'webphoto-gallery' ), value: 'grid' },
							{ label: __( 'Masonry (uncropped)', 'webphoto-gallery' ), value: 'masonry' },
						],
						onChange: set( 'layout' ),
					} ),
					el( c.RangeControl, {
						label: __( 'Most photos to show (0 = all)', 'webphoto-gallery' ),
						min: 0,
						max: 200,
						value: a.limit,
						onChange: set( 'limit' ),
					} ),
					el( c.SelectControl, {
						label: __( 'Clicking a photo', 'webphoto-gallery' ),
						value: a.link,
						options: [
							{ label: __( 'Opens it in a lightbox', 'webphoto-gallery' ), value: 'lightbox' },
							{ label: __( 'Opens the album on WebPhoto', 'webphoto-gallery' ), value: 'webphoto' },
							{ label: __( 'Does nothing', 'webphoto-gallery' ), value: 'none' },
						],
						onChange: set( 'link' ),
					} )
				)
			);

			var body = a.gallery
				? el( ServerSideRender, { block: 'webphoto/gallery', attributes: a } )
				: el(
						c.Placeholder,
						{
							icon: 'format-gallery',
							label: __( 'WebPhoto Gallery', 'webphoto-gallery' ),
							instructions: __( 'Paste a public gallery link or an album’s shared link from WebPhoto.', 'webphoto-gallery' ),
						},
						el( c.TextControl, {
							value: a.gallery,
							placeholder: 'https://photos.example.com/g/summer-trip',
							onChange: set( 'gallery' ),
							__nextHasNoMarginBottom: true,
						} )
				  );

			return el( 'div', blockProps, controls, body );
		},
		save: function () {
			return null;
		},
	} );
} )( window.wp );
