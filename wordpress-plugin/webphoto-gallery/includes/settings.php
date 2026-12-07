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
add_action( 'admin_notices', 'webphoto_gallery_setup_notice' );

function webphoto_gallery_admin_menu() {
	$hook = add_options_page(
		__( 'WebPhoto Gallery', 'webphoto-gallery' ),
		__( 'WebPhoto Gallery', 'webphoto-gallery' ),
		'manage_options',
		'webphoto-gallery',
		'webphoto_gallery_settings_page'
	);
	add_action( 'admin_print_scripts-' . $hook, 'webphoto_gallery_settings_assets' );
}

function webphoto_gallery_settings_assets() {
	wp_enqueue_style( 'webphoto-gallery-admin', WEBPHOTO_GALLERY_URL . 'assets/admin.css', array(), WEBPHOTO_GALLERY_VERSION );
	wp_enqueue_script( 'webphoto-gallery-settings', WEBPHOTO_GALLERY_URL . 'assets/settings.js', array( 'wp-api-fetch' ), WEBPHOTO_GALLERY_VERSION, true );
	wp_localize_script(
		'webphoto-gallery-settings',
		'webphotoGallerySettings',
		array(
			'hasKey'   => '' !== webphoto_gallery_api_key(),
			'checking' => __( 'Checking…', 'webphoto-gallery' ),
		)
	);
}

/** Nudge admins to finish setup right after activating. */
function webphoto_gallery_setup_notice() {
	if ( '' !== webphoto_gallery_public_url() || ! current_user_can( 'manage_options' ) ) {
		return;
	}
	$screen = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
	if ( $screen && in_array( $screen->id, array( 'plugins', 'dashboard' ), true ) ) {
		echo '<div class="notice notice-info"><p>' . esc_html__( 'WebPhoto Gallery is almost ready.', 'webphoto-gallery' )
			. ' <a href="' . esc_url( admin_url( 'options-general.php?page=webphoto-gallery' ) ) . '">' . esc_html__( 'Connect it to your WebPhoto server', 'webphoto-gallery' ) . '</a></p></div>';
	}
}

/** Normalise a WebPhoto address: add https://, drop a pasted gallery path and trailing slash. */
function webphoto_gallery_clean_url( $value ) {
	$value = trim( (string) $value );
	if ( '' === $value ) {
		return '';
	}
	if ( ! preg_match( '~^https?://~i', $value ) ) {
		$value = 'https://' . $value;
	}
	$value = esc_url_raw( $value, array( 'http', 'https' ) );
	$value = preg_replace( '~[?#].*$~', '', $value );
	$value = preg_replace( '~/(g|s|explore|login|albums|settings)(/.*)?$~', '', $value );
	return untrailingslashit( $value );
}

function webphoto_gallery_sanitize_url( $value ) {
	$clean = webphoto_gallery_clean_url( $value );
	// Saved galleries belong to the old address; keep them when the address didn't change.
	if ( $clean !== webphoto_gallery_public_url() && $clean !== untrailingslashit( (string) get_option( 'webphoto_gallery_internal', '' ) ) ) {
		webphoto_gallery_clear_cache();
		$GLOBALS['webphoto_gallery_address_changed'] = true;
	}
	return $clean;
}

/** An empty key field keeps the saved key; "Disconnect" removes it. */
function webphoto_gallery_sanitize_key( $value ) {
	// phpcs:ignore WordPress.Security.NonceVerification.Missing -- options.php checks the nonce.
	if ( ! empty( $_POST['webphoto_gallery_disconnect'] ) ) {
		return '';
	}
	$value = trim( (string) $value );
	if ( '' === $value ) {
		// The saved key only ever goes to the address it was given for: a new address needs the key pasted again.
		if ( ! empty( $GLOBALS['webphoto_gallery_address_changed'] ) && '' !== webphoto_gallery_api_key() ) {
			add_settings_error( 'webphoto_gallery_api_key', 'webphoto_key_dropped', __( 'The WebPhoto address changed, so the saved account key was removed. Paste a Website plugin key for the new address.', 'webphoto-gallery' ), 'warning' );
			return '';
		}
		return webphoto_gallery_api_key();
	}
	if ( ! preg_match( '~^wpk_[A-Za-z0-9_-]{10,200}$~', $value ) ) {
		add_settings_error( 'webphoto_gallery_api_key', 'webphoto_key_format', __( 'That doesn’t look like a WebPhoto API key (they start with wpk_). The key was not saved.', 'webphoto-gallery' ) );
		return webphoto_gallery_api_key();
	}
	// Only accept keys that can't see the rest of the library.
	$base = webphoto_gallery_fetch_url();
	// phpcs:disable WordPress.Security.NonceVerification.Missing -- options.php checks the nonce.
	foreach ( array( 'webphoto_gallery_internal', 'webphoto_gallery_server' ) as $field ) {
		if ( isset( $_POST[ $field ] ) && '' !== webphoto_gallery_clean_url( wp_unslash( $_POST[ $field ] ) ) ) {
			$base = webphoto_gallery_clean_url( wp_unslash( $_POST[ $field ] ) );
			break;
		}
	}
	// phpcs:enable
	if ( '' !== $base ) {
		$scope = webphoto_gallery_key_scope( $base, $value, true );
		if ( ! is_wp_error( $scope ) && 'sites' !== $scope ) {
			add_settings_error( 'webphoto_gallery_api_key', 'webphoto_key_scope', '' === $scope ? __( 'WebPhoto didn’t accept that key. The key was not saved.', 'webphoto-gallery' ) : webphoto_gallery_wrong_key_message() );
			return webphoto_gallery_api_key();
		}
	}
	return $value;
}

function webphoto_gallery_register_settings() {
	register_setting( 'webphoto_gallery', 'webphoto_gallery_server', array( 'type' => 'string', 'sanitize_callback' => 'webphoto_gallery_sanitize_url', 'default' => '' ) );
	register_setting( 'webphoto_gallery', 'webphoto_gallery_internal', array( 'type' => 'string', 'sanitize_callback' => 'webphoto_gallery_sanitize_url', 'default' => '' ) );
	register_setting( 'webphoto_gallery', 'webphoto_gallery_api_key', array( 'type' => 'string', 'sanitize_callback' => 'webphoto_gallery_sanitize_key', 'default' => '' ) );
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
}

function webphoto_gallery_handle_clear_cache() {
	if ( ! current_user_can( 'manage_options' ) ) {
		wp_die( esc_html__( 'You are not allowed to do that.', 'webphoto-gallery' ), 403 );
	}
	check_admin_referer( 'webphoto_gallery_clear_cache' );
	webphoto_gallery_refresh_all();
	wp_safe_redirect( add_query_arg( array( 'page' => 'webphoto-gallery', 'cache-cleared' => '1' ), admin_url( 'options-general.php' ) ) );
	exit;
}

function webphoto_gallery_settings_page() {
	if ( ! current_user_can( 'manage_options' ) ) {
		return;
	}
	$server   = webphoto_gallery_public_url();
	$internal = (string) get_option( 'webphoto_gallery_internal', '' );
	$key      = webphoto_gallery_api_key();
	?>
	<div class="wrap webphoto-settings">
		<h1><?php esc_html_e( 'WebPhoto Gallery', 'webphoto-gallery' ); ?></h1>
		<?php if ( isset( $_GET['cache-cleared'] ) ) : // phpcs:ignore WordPress.Security.NonceVerification.Recommended ?>
			<div class="notice notice-success is-dismissible"><p><?php esc_html_e( 'Done. All galleries on your site now match WebPhoto.', 'webphoto-gallery' ); ?></p></div>
		<?php endif; ?>

		<form method="post" action="options.php" id="webphoto-settings-form">
			<?php settings_fields( 'webphoto_gallery' ); ?>

			<div class="webphoto-card">
				<h2><span class="webphoto-step">1</span><?php esc_html_e( 'Your WebPhoto address', 'webphoto-gallery' ); ?></h2>
				<p class="description"><?php esc_html_e( 'The address you type in your browser to open WebPhoto.', 'webphoto-gallery' ); ?></p>
				<input type="url" class="regular-text code webphoto-wide" id="webphoto_gallery_server" name="webphoto_gallery_server" value="<?php echo esc_attr( $server ); ?>" placeholder="https://photos.example.com" autocomplete="off">
				<p class="webphoto-status" id="webphoto-status-server" aria-live="polite"></p>
				<p class="webphoto-status" id="webphoto-status-images" aria-live="polite"></p>

				<details class="webphoto-more" <?php echo '' !== $internal ? 'open' : ''; ?>>
					<summary><?php esc_html_e( 'WordPress is on the same network as WebPhoto', 'webphoto-gallery' ); ?></summary>
					<p class="description"><?php esc_html_e( 'Optional. If WordPress can’t reach the address above from inside your network, give the local address here (for example http://192.168.1.10:8181). Visitors never see it.', 'webphoto-gallery' ); ?></p>
					<input type="url" class="regular-text code webphoto-wide" id="webphoto_gallery_internal" name="webphoto_gallery_internal" value="<?php echo esc_attr( $internal ); ?>" placeholder="http://192.168.1.10:8181" autocomplete="off">
				</details>
			</div>

			<div class="webphoto-card">
				<h2><span class="webphoto-step">2</span><?php esc_html_e( 'See your link-shared albums too', 'webphoto-gallery' ); ?> <span class="webphoto-optional"><?php esc_html_e( 'optional', 'webphoto-gallery' ); ?></span></h2>
				<p class="description"><?php esc_html_e( 'Public galleries always appear in the picker. To also pick albums you’ve shared by link, connect your WebPhoto account:', 'webphoto-gallery' ); ?></p>
				<ol class="webphoto-howto">
					<li><?php esc_html_e( 'In WebPhoto, open Settings → API keys → New API key.', 'webphoto-gallery' ); ?></li>
					<li><?php esc_html_e( 'Name it “WordPress” and choose Website plugin.', 'webphoto-gallery' ); ?></li>
					<li><?php esc_html_e( 'Copy the key and paste it here.', 'webphoto-gallery' ); ?></li>
				</ol>
				<?php if ( '' !== $key ) : ?>
					<p class="webphoto-keyline">
						<?php
						/* translators: %s: last characters of the saved key */
						echo esc_html( sprintf( __( 'A key ending in …%s is saved.', 'webphoto-gallery' ), substr( $key, -4 ) ) );
						?>
						<label><input type="checkbox" name="webphoto_gallery_disconnect" value="1" id="webphoto_gallery_disconnect"> <?php esc_html_e( 'Disconnect', 'webphoto-gallery' ); ?></label>
					</p>
				<?php endif; ?>
				<input type="password" class="regular-text code webphoto-wide" id="webphoto_gallery_api_key" name="webphoto_gallery_api_key" value="" placeholder="<?php echo '' !== $key ? esc_attr__( 'Paste a new key to replace it', 'webphoto-gallery' ) : 'wpk_…'; ?>" autocomplete="new-password" spellcheck="false">
				<p class="webphoto-status" id="webphoto-status-account" aria-live="polite"></p>
				<p class="description"><?php esc_html_e( 'A Website plugin key can only list albums you already share. It can’t see private albums or anything else in WebPhoto, even if this site were hacked.', 'webphoto-gallery' ); ?></p>
			</div>

			<div class="webphoto-card">
				<h2><span class="webphoto-step">3</span><?php esc_html_e( 'Keeping up to date', 'webphoto-gallery' ); ?></h2>
				<p class="description"><?php esc_html_e( 'Galleries on your site update by themselves when you add or remove photos in WebPhoto. To keep pages fast, WordPress checks for changes every', 'webphoto-gallery' ); ?>
					<input type="number" min="0" max="1440" step="1" class="small-text" id="webphoto_gallery_cache_minutes" name="webphoto_gallery_cache_minutes" value="<?php echo (int) get_option( 'webphoto_gallery_cache_minutes', 15 ); ?>">
					<?php esc_html_e( 'minutes.', 'webphoto-gallery' ); ?>
				</p>
			</div>

			<?php submit_button( __( 'Save', 'webphoto-gallery' ) ); ?>
		</form>

		<?php if ( '' !== $server ) : ?>
			<form method="post" action="<?php echo esc_url( admin_url( 'admin-post.php' ) ); ?>" class="webphoto-refresh">
				<input type="hidden" name="action" value="webphoto_gallery_clear_cache">
				<?php wp_nonce_field( 'webphoto_gallery_clear_cache' ); ?>
				<?php submit_button( __( 'Refresh all galleries now', 'webphoto-gallery' ), 'secondary', 'submit', false ); ?>
				<span class="description"><?php esc_html_e( 'Shows changes from WebPhoto straight away instead of waiting.', 'webphoto-gallery' ); ?></span>
			</form>

			<div class="webphoto-card webphoto-next">
				<h2><?php esc_html_e( 'Adding photos to a page', 'webphoto-gallery' ); ?></h2>
				<p><?php esc_html_e( 'In the block editor, add the “WebPhoto Gallery” block and click “Choose from WebPhoto”. In the classic editor, click the “Add WebPhoto” button above the text box. Pick an album, or just the photos you want, and you’re done.', 'webphoto-gallery' ); ?></p>
			</div>
		<?php endif; ?>
	</div>
	<?php
}
