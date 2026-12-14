=== WebPhoto Gallery ===
Contributors: webphoto
Tags: gallery, photos, album, lightbox, self-hosted
Requires at least: 6.1
Tested up to: 7.1
Requires PHP: 7.4
Stable tag: 1.11.1
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Show albums from your self-hosted WebPhoto server on your WordPress site as a photo grid with a lightbox.

== Description ==

WebPhoto Gallery embeds albums from a [WebPhoto](https://github.com/prezmc/webphoto) server, a self-hosted photo library:

* **Public galleries** (the ones listed under Public galleries, with links like `https://photos.example.com/g/summer-trip`)
* **Albums shared by link** (`https://photos.example.com/s/…`)

No links or codes to copy: click **Choose from WebPhoto** in the block (or **Add WebPhoto** in the classic editor), pick an album from its cover pictures, and add the whole album or just the photos you want, in the order you want.

Photos appear as a responsive square grid or an uncropped masonry layout. Clicking a photo opens a lightbox with keyboard, swipe and screen-reader support; videos play in it too.

Each album's sharing settings in WebPhoto are respected:

* Captions and file names show only when the album shares them. Dates show only when you turn them on and the album shares them.
* The download button appears only when the album allows downloads.
* Password-protected albums are never embedded. Visitors see the album title and a link to open it on WebPhoto, where they enter the password.
* Private albums, expired links and albums whose sharing was turned off can't be shown at all.

= Staying up to date =

Nothing is copied into WordPress. Galleries are read from WebPhoto and remembered for a short while (15 minutes by default) to keep pages fast, so photos you add to or remove from an album show up on your site by themselves. If you chose particular photos, only those are shown. If WebPhoto is briefly offline, pages keep the last good copy of the gallery instead of showing nothing.

= Shortcodes =

`[webphoto gallery="summer-trip"]`

You don't need to type these: the picker inserts them. For reference:

* `gallery` — a public gallery name (the part after `/g/`), a public gallery link, or a shared album link. Required.
* `photos` — photo IDs to show, in order (set by the picker). Leave out to show the whole album.
* `order` — for a whole album: `album` (default: as arranged in WebPhoto, or oldest first if it hasn't been arranged), `oldest` first or `newest` first.
* `columns` — 1 to 8 (default 4). For a slideshow, how many photos show at a time.
* `size` — how big each photo appears: `small`, `medium`, `large`, or `full` to fill the width (default). Bigger sizes load sharper images.
* `layout` — `grid` (default), `mosaic` (one big photo with smaller ones beside it), `slideshow` (swipe or use the arrows), `masonry` (whole photos, no cropping), or `column` (one photo under another, each whole in its original shape; `size` sets how wide).
* `align` — `left` or `right` (text flows around the photos), `center`, `wide` or `full` (if your theme supports them). Default: none.
* `shape` — photo shape for grid, mosaic and slideshow: `square`, `landscape` (3:2), `portrait` (2:3) or `wide` (16:9). Default: square, or landscape for slideshows.
* `spacing` — space between photos: `none`, `small`, `normal` (default) or `large`.
* `dates` — `yes` to show when the photos were taken (under the title and in the large view). Off by default; never shown if the album hides dates in WebPhoto.
* `limit` — show at most this many photos, with a "See all" link (default 0 = all).
* `link` — `lightbox` (default), `webphoto` (opens the album on WebPhoto) or `none`.
* `title`, `description` — `yes` to show the album's name (with its photo count) or description above the photos. Off by default.
* `framing` — pan and zoom for chosen photos, set by the picker: `id:x,y,zoom` separated by `;`, with `x` and `y` the point to keep in view in percent (`50,50` is the middle) and `zoom` from 1 to 4. Used by grid, mosaic and slideshow layouts.
* `captions` — `no` hides photo captions, on the photos and in the large view. Default `yes` (shown when the album shares captions).

`[webphoto_galleries columns="3" limit="0"]` lists all public galleries on the server as cards that link to WebPhoto. Password-protected galleries are left out.

= Block =

Add the **WebPhoto Gallery** block and click **Choose from WebPhoto**. Use **Change album** and **Choose photos** in the block toolbar to change it later; layout options are in the block sidebar.

= Classic editor =

Click **Add WebPhoto** next to Add Media. The same picker opens and the gallery is inserted for you.

== Installation ==

1. Download the plugin: [webphoto-gallery.zip](https://github.com/prezmc/webphoto/releases/download/wordpress-plugin/webphoto-gallery.zip). Don't unzip it.
2. In WordPress, go to **Plugins → Add New Plugin**, click **Upload Plugin** at the top, choose the zip you downloaded, and click **Install Now**. Then click **Activate**.
3. Go to **Settings → WebPhoto Gallery** and type the address you use to open WebPhoto (for example `https://photos.example.com`). A green tick appears when WordPress can reach it.
4. Optional: to also pick albums you've shared by link, not just public galleries, create an API key in WebPhoto under **Settings → API keys** and choose **Website plugin**, paste it into step 2 of the settings page, and click **Save**. Website plugin keys can only list albums you already share, so even a hacked website can't see the rest of your library; the plugin refuses other kinds of keys.
5. If WordPress runs on the same network as WebPhoto and can't reach the public address, open "WordPress is on the same network as WebPhoto" and give the local address. Photos still load from the public address.

= Updates =

From version 1.2.0 on, updates appear in WordPress like any other plugin's: you'll see "There is a new version of WebPhoto Gallery available" on the Plugins screen and under Dashboard → Updates, with an **Update now** button. You can also click **Enable auto-updates** on the Plugins screen to have WordPress install them for you. The plugin checks this project's GitHub release a few times a day and sends nothing about your site. To check right away, click **Check for updates** under the plugin's name on the Plugins screen (version 1.2.2 and later), or **Check again** under Dashboard → Updates.

If you have version 1.1.1 or earlier, update once by hand: download the zip again, upload it the same way, and click **Replace current with uploaded**.

Your WebPhoto server needs a version from December 2026 or later. Older versions tell browsers not to show their photos on other sites, so galleries would stay empty.

== Frequently Asked Questions ==

= Why don't new photos show up straight away? =

Album data is remembered for a few minutes to keep pages fast. Click **Refresh all galleries now** on the settings page to update straight away.

= Can I show a password-protected album? =

No. Showing it on your site would reveal photos the album's password is meant to protect. Remove the password in WebPhoto, or let visitors follow the link.

= My visitors see nothing where the gallery should be. =

Signed-in editors see a message explaining the problem (wrong address, album not shared, link expired). Visitors see nothing so a broken gallery doesn't clutter the page.

== Changelog ==

= 1.11.1 =
* Fix: dates could show a day or a month early on sites in timezones west of UTC (for example an album dated 1 March 2016 showing as February 2016). Dates now show as they were set in WebPhoto, including album dates (needs an up-to-date WebPhoto).

= 1.11.0 =
* Works with WebPhoto's Analytics (Admin → Analytics): your WebPhoto server can now see which page of your site showed an album, and which photos visitors opened in the lightbox. Only the page's path is sent to your own WebPhoto server, never its query string or anything about the visitor. Album-list covers no longer count as the album being shown.

= 1.10.0 =
* Frame chosen photos: in the picker, click a chosen photo in the tray at the bottom to move it and zoom in or out (drag, slider, scroll wheel, trackpad or two-finger pinch, arrow keys and + / −). The framing is used by the Grid, Featured and Slideshow layouts and adapts to the photo shape you pick. It's saved with the gallery (`framing` in the shortcode).
* Album covers show the way they were framed in WebPhoto, on `[webphoto_galleries]` cards and in the picker. (Needs an up-to-date WebPhoto.)

= 1.9.1 =
* Fix: in the classic editor, the gallery preview could be cut off after changing its layout with the pencil (for example to Vertical column). The preview now grows to fit as photos load.

= 1.9.0 =
* New layout: Vertical column. Photos one under another, each whole in its original shape (no cropping). Photo size sets how wide they are; alignment works too.

= 1.8.1 =
* Classic editor: "Captions: Hidden" in the picker's Layout & alignment panel hides photo captions (the block already has a Photo captions switch).

= 1.8.0 =
* Just the photos by default: the album's name, photo count and description no longer appear above a gallery unless you turn on "Album title" (block Text settings, the classic editor's Layout & alignment panel, or `title="yes"`). Galleries already in posts change too.

= 1.7.0 =
* Dates are now off unless you turn them on: no date range under the title and no date in the large view. Turn on "Dates" in the block's Text settings, in the classic editor's "Layout & alignment" panel, or with `dates="yes"`.
* With the album title turned off, the line with the photo count is gone too.

= 1.6.0 =
* Alignment: left or right with text flowing around the photos, center, wide and full width. In the block editor use the toolbar's alignment button; in the classic editor, the picker's new "Layout & alignment" panel.
* New layouts: Featured (one big photo with smaller ones beside it) and Slideshow (swipe, scroll or use the arrows), alongside Grid and Masonry.
* Photo shape (square, landscape, portrait, widescreen) and space between photos.
* The classic editor's picker has a "Layout & alignment" panel with all of these; the pencil on a gallery reopens it with the current choices.

= 1.5.0 =
* Albums now show oldest first by default, like in WebPhoto. An album arranged by hand in WebPhoto keeps its own order. (Needs an up-to-date WebPhoto.)
* New "Album order" choice (the default) beside Oldest first and Newest first. Oldest and Newest now sort by date, so they also work on albums arranged by hand.

= 1.4.0 =
* Security: the account key must be a WebPhoto "Website plugin" key, which can list albums you already share and nothing else. Read-only and read & write keys are refused, so a hacked website can't reach the rest of your library. If you saved a read-only key before, the picker asks you to replace it (needs an up-to-date WebPhoto).
* Security: the key is never sent after a redirect, never sent to an address typed into the settings check, and is removed when the WebPhoto address changes.
* Security: contributors (who can't publish) no longer see the list of albums shared by link; they can still paste an album's link.
* Security: answers from WebPhoto and the update server are size-limited and cleaned before use.
* The picker warns that choosing a few photos from a link-shared album still lets visitors find the whole album.

= 1.3.0 =
* Photo size option (Small, Medium, Large, Fill the width) in the block's Layout settings, the classic editor's picker and the `size` shortcode option.
* Sharper photos when they're shown big: the browser now picks WebPhoto's larger image only when a photo needs it, and the small one otherwise.

= 1.2.2 =
* New "Check for updates" link on the Plugins page: checks for a new version right away instead of waiting for WordPress's twice-a-day check.

= 1.2.1 =
* Classic editor: galleries show as a live preview instead of shortcode text; the pencil reopens the picker.
* The Add WebPhoto button's icon now matches Add Media.
* Faster pages: visitors never wait for WebPhoto once a gallery has loaded before. Older copies are shown instantly and refreshed in the background.
* Gallery styles load in the page head only on pages with a gallery, and the browser connects to WebPhoto early. The lightbox script is deferred.
* Saving settings no longer throws away saved galleries; "Refresh all galleries now" updates them in place.

= 1.2.0 =
* Updates now show up in WordPress, with one-click Update now and optional automatic updates.

= 1.1.1 =
* The picker sorts albums and photos newest first, with the same sort choices as WebPhoto (newest or oldest photos, recently updated, title, most photos). The album sort is remembered.
* A whole album can be shown oldest first on the page.
* The account check on the settings page now says how many of your albums are public, shared by link, password protected and private, and how to offer an album in the picker.

= 1.1.0 =
* Visual picker: choose albums from their covers, search, and pick individual photos in any order (drag to reorder).
* "Add WebPhoto" button for the classic editor.
* Optional WebPhoto account key to pick albums shared by link.
* Settings check the connection as you type and explain what to fix.
* Galleries keep their last good copy if WebPhoto is briefly offline.

= 1.0.0 =
* First release: [webphoto] and [webphoto_galleries] shortcodes, WebPhoto Gallery block, lightbox, settings page with connection check and cache control.
