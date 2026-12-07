=== WebPhoto Gallery ===
Contributors: webphoto
Tags: gallery, photos, album, lightbox, self-hosted
Requires at least: 6.1
Tested up to: 6.9
Requires PHP: 7.4
Stable tag: 1.0.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Show albums from your self-hosted WebPhoto server on your WordPress site as a photo grid with a lightbox.

== Description ==

WebPhoto Gallery embeds albums from a [WebPhoto](https://github.com/prezmc/webphoto) server, a self-hosted photo library:

* **Public galleries** (the ones listed under Public galleries, with links like `https://photos.example.com/g/summer-trip`)
* **Albums shared by link** (`https://photos.example.com/s/…`)

Photos appear as a responsive square grid or an uncropped masonry layout. Clicking a photo opens a lightbox with keyboard, swipe and screen-reader support; videos play in it too.

Each album's sharing settings in WebPhoto are respected:

* Dates, captions and file names show only when the album shares them.
* The download button appears only when the album allows downloads.
* Password-protected albums are never embedded. Visitors see the album title and a link to open it on WebPhoto, where they enter the password.
* Private albums, expired links and albums whose sharing was turned off can't be shown at all.

Album data is fetched by WordPress from WebPhoto's public, no-login API and cached (15 minutes by default). Photos load directly from your WebPhoto server.

= Shortcodes =

`[webphoto gallery="summer-trip"]`

* `gallery` — a public gallery name (the part after `/g/`), a public gallery link, or a shared album link. Required.
* `columns` — 1 to 8 (default 4).
* `layout` — `grid` (square crops, default) or `masonry` (whole photos).
* `limit` — show at most this many photos, with a "See all" link (default 0 = all).
* `link` — `lightbox` (default), `webphoto` (opens the album on WebPhoto) or `none`.
* `title`, `description`, `captions` — `yes` (default) or `no`.

`[webphoto_galleries columns="3" limit="0"]` lists all public galleries on the server as cards that link to WebPhoto. Password-protected galleries are left out.

= Block =

Add the **WebPhoto Gallery** block and paste a gallery or shared link. The same options are in the block sidebar.

== Installation ==

1. Upload the `webphoto-gallery` folder to `/wp-content/plugins/`, or upload the zip under Plugins → Add New → Upload Plugin.
2. Activate the plugin.
3. Go to Settings → WebPhoto Gallery and enter the HTTPS address of your WebPhoto server (the address visitors use). The page shows whether WordPress can reach it and lists your public galleries with ready-made shortcodes.
4. If WordPress runs on the same network as WebPhoto, you can also give a local address for WordPress to fetch album data from. Photos still load from the public address.

Use a WebPhoto version that ships this plugin (the `wordpress-plugin` folder in its repository): earlier versions tell browsers not to load their images on other sites, so the grid would stay empty.

== Frequently Asked Questions ==

= Why don't new photos show up straight away? =

Album data is cached. Use **Clear cache** on the settings page, or set the cache time to 0 while you set things up.

= Can I show a password-protected album? =

No. Showing it on your site would reveal photos the album's password is meant to protect. Remove the password in WebPhoto, or let visitors follow the link.

= My visitors see nothing where the gallery should be. =

Signed-in editors see a message explaining the problem (wrong address, album not shared, link expired). Visitors see nothing so a broken gallery doesn't clutter the page.

== Changelog ==

= 1.0.0 =
* First release: [webphoto] and [webphoto_galleries] shortcodes, WebPhoto Gallery block, lightbox, settings page with connection check and cache control.
