<?php
/**
 * Settings → WebPhoto Gallery.
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

add_action( 'admin_menu', 'webphoto_gallery_admin_menu' );
add_action( 'admin_init', 'webphoto_gallery_register_settings' );
add_action( 'admin_post_webphoto_gallery_clear_cache', 'webphoto_gallery_handle_clear_cache' );

function webphoto_gallery_admin_menu() {
	add_options_page(
		__( 'WebPhoto Gallery', 'webphoto-gallery' ),
		__( 'WebPhoto Gallery', 'webphoto-gallery' ),
		'manage_options',
		'webphoto-gallery',
		'webphoto_gallery_settings_page'
	);
}

function webphoto_gallery_sanitize_url( $value ) {
	$value = trim( (string) $value );
	if ( '' === $value ) {
		return '';
	}
	if ( ! preg_match( '~^https?://~i', $value ) ) {
		$value = 'https://' . $value;
	}
	$value = esc_url_raw( $value, array( 'http', 'https' ) );
	// Only scheme, host, port and an optional base path; drop anything after /g/ or /s/ if a gallery link was pasted.
	$value = preg_replace( '~/(g|s|explore)(/.*)?$~', '', $value );
	webphoto_gallery_clear_cache();
	return untrailingslashit( $value );
}

function webphoto_gallery_register_settings() {
	register_setting(
		'webphoto_gallery',
		'webphoto_gallery_server',
		array( 'type' => 'string', 'sanitize_callback' => 'webphoto_gallery_sanitize_url', 'default' => '' )
	);
	register_setting(
		'webphoto_gallery',
		'webphoto_gallery_internal',
		array( 'type' => 'string', 'sanitize_callback' => 'webphoto_gallery_sanitize_url', 'default' => '' )
	);
	register_setting(
		'webphoto_gallery',
		'webphoto_gallery_cache_minutes',
		array(
			'type'              => 'integer',
			'default'           => 15,
			'sanitize_callback' => function ( $v ) {
				return max( 0, min( 1440, (int) $v ) );
			},
		)
	);

	add_settings_section( 'webphoto_gallery_main', '', '__return_false', 'webphoto-gallery' );
	add_settings_field( 'webphoto_gallery_server', __( 'WebPhoto address', 'webphoto-gallery' ), 'webphoto_gallery_field_server', 'webphoto-gallery', 'webphoto_gallery_main', array( 'label_for' => 'webphoto_gallery_server' ) );
	add_settings_field( 'webphoto_gallery_internal', __( 'Address WordPress fetches from (optional)', 'webphoto-gallery' ), 'webphoto_gallery_field_internal', 'webphoto-gallery', 'webphoto_gallery_main', array( 'label_for' => 'webphoto_gallery_internal' ) );
	add_settings_field( 'webphoto_gallery_cache_minutes', __( 'Cache album data for', 'webphoto-gallery' ), 'webphoto_gallery_field_cache', 'webphoto-gallery', 'webphoto_gallery_main', array( 'label_for' => 'webphoto_gallery_cache_minutes' ) );
}

function webphoto_gallery_field_server() {
	printf(
		'<input type="url" class="regular-text code" id="webphoto_gallery_server" name="webphoto_gallery_server" value="%s" placeholder="https://photos.example.com">',
		esc_attr( get_option( 'webphoto_gallery_server', '' ) )
	);
	echo '<p class="description">' . esc_html__( 'The HTTPS address visitors use to open WebPhoto. Photos load from here, so it must be reachable from the internet.', 'webphoto-gallery' ) . '</p>';
}

function webphoto_gallery_field_internal() {
	printf(
		'<input type="url" class="regular-text code" id="webphoto_gallery_internal" name="webphoto_gallery_internal" value="%s" placeholder="http://192.168.1.10:8181">',
		esc_attr( get_option( 'webphoto_gallery_internal', '' ) )
	);
	echo '<p class="description">' . esc_html__( 'Leave empty unless WordPress runs on the same network as WebPhoto and should fetch album lists directly. Only used by the server, never shown to visitors.', 'webphoto-gallery' ) . '</p>';
}

function webphoto_gallery_field_cache() {
	printf(
		'<input type="number" min="0" max="1440" step="1" class="small-text" id="webphoto_gallery_cache_minutes" name="webphoto_gallery_cache_minutes" value="%d"> %s',
		(int) get_option( 'webphoto_gallery_cache_minutes', 15 ),
		esc_html__( 'minutes (0 turns caching off)', 'webphoto-gallery' )
	);
	echo '<p class="description">' . esc_html__( 'New photos, removed photos and changed sharing settings show up on your site after this long.', 'webphoto-gallery' ) . '</p>';
}

function webphoto_gallery_handle_clear_cache() {
	if ( ! current_user_can( 'manage_options' ) ) {
		wp_die( esc_html__( 'You are not allowed to do that.', 'webphoto-gallery' ), 403 );
	}
	check_admin_referer( 'webphoto_gallery_clear_cache' );
	webphoto_gallery_clear_cache();
	wp_safe_redirect( add_query_arg( array( 'page' => 'webphoto-gallery', 'cache-cleared' => '1' ), admin_url( 'options-general.php' ) ) );
	exit;
}

function webphoto_gallery_settings_page() {
	if ( ! current_user_can( 'manage_options' ) ) {
		return;
	}
	$server = webphoto_gallery_public_url();
	?>
	<div class="wrap">
		<h1><?php esc_html_e( 'WebPhoto Gallery', 'webphoto-gallery' ); ?></h1>
		<?php if ( isset( $_GET['cache-cleared'] ) ) : // phpcs:ignore WordPress.Security.NonceVerification.Recommended ?>
			<div class="notice notice-success is-dismissible"><p><?php esc_html_e( 'Cache cleared. Galleries reload from WebPhoto on their next view.', 'webphoto-gallery' ); ?></p></div>
		<?php endif; ?>

		<form method="post" action="options.php">
			<?php
			settings_fields( 'webphoto_gallery' );
			do_settings_sections( 'webphoto-gallery' );
			submit_button();
			?>
		</form>

		<?php if ( '' !== $server ) : ?>
			<h2><?php esc_html_e( 'Connection', 'webphoto-gallery' ); ?></h2>
			<?php
			$res = webphoto_gallery_get( '/explore' );
			if ( $res['error'] ) {
				echo '<div class="notice notice-error inline"><p>' . esc_html( $res['error'] ) . '</p></div>';
			} else {
				$albums = isset( $res['body']['albums'] ) ? (array) $res['body']['albums'] : array();
				echo '<p>' . esc_html(
					sprintf(
						/* translators: %d: number of public galleries */
						_n( 'Connected. WebPhoto has %d public gallery:', 'Connected. WebPhoto has %d public galleries:', count( $albums ), 'webphoto-gallery' ),
						count( $albums )
					)
				) . '</p>';
				if ( $albums ) {
					echo '<table class="widefat striped" style="max-width:48rem"><thead><tr><th>' . esc_html__( 'Gallery', 'webphoto-gallery' ) . '</th><th>' . esc_html__( 'Shortcode', 'webphoto-gallery' ) . '</th></tr></thead><tbody>';
					foreach ( $albums as $a ) {
						$slug = isset( $a['slug'] ) ? (string) $a['slug'] : '';
						echo '<tr><td>' . esc_html( isset( $a['title'] ) ? $a['title'] : '' );
						if ( ! empty( $a['locked'] ) ) {
							echo ' <em>(' . esc_html__( 'password protected, can\'t be embedded', 'webphoto-gallery' ) . ')</em>';
						}
						echo '</td><td>';
						if ( '' !== $slug && empty( $a['locked'] ) ) {
							echo '<code>[webphoto gallery="' . esc_html( $slug ) . '"]</code>';
						}
						echo '</td></tr>';
					}
					echo '</tbody></table>';
				}
			}
			?>
			<form method="post" action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>" style="margin-top:1em">
				<input type="hidden" name="action" value="webphoto_gallery_clear_cache">
				<?php wp_nonce_field( 'webphoto_gallery_clear_cache' ); ?>
				<?php submit_button( __( 'Clear cache', 'webphoto-gallery' ), 'secondary', 'submit', false ); ?>
			</form>
		<?php endif; ?>

		<h2><?php esc_html_e( 'How to use', 'webphoto-gallery' ); ?></h2>
		<p><?php esc_html_e( 'Add the “WebPhoto Gallery” block, or a shortcode:', 'webphoto-gallery' ); ?></p>
		<ul style="list-style:disc;padding-left:2em">
			<li><code>[webphoto gallery="summer-trip"]</code> — <?php esc_html_e( 'a public gallery (the name after /g/ in its link)', 'webphoto-gallery' ); ?></li>
			<li><code>[webphoto gallery="https://photos.example.com/s/…"]</code> — <?php esc_html_e( 'an album shared by link', 'webphoto-gallery' ); ?></li>
			<li><code>[webphoto gallery="summer-trip" columns="3" layout="masonry" limit="12" link="lightbox"]</code></li>
			<li><code>[webphoto_galleries columns="3"]</code> — <?php esc_html_e( 'all public galleries as cards that link to WebPhoto', 'webphoto-gallery' ); ?></li>
		</ul>
		<p><?php esc_html_e( 'Each album\'s sharing settings in WebPhoto decide what is shown: dates, captions, file names and the download button. Password-protected albums are never embedded; visitors get a link to open them on WebPhoto.', 'webphoto-gallery' ); ?></p>
	</div>
	<?php
}
