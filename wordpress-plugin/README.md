# WebPhoto Gallery for WordPress

Show your WebPhoto albums on a WordPress site. Pick an album from its cover pictures, or choose just the photos you want, and they appear as a photo grid that opens large when clicked. No links or codes to copy.

## Install

1. **Download [webphoto-gallery.zip](https://github.com/prezmc/webphoto/releases/download/wordpress-plugin/webphoto-gallery.zip).** Don't unzip it.
2. In WordPress, go to **Plugins → Add New Plugin** and click **Upload Plugin** at the top.
3. Choose the zip, click **Install Now**, then **Activate**.
4. Go to **Settings → WebPhoto Gallery** and type the address you use to open WebPhoto (for example `https://photos.example.com`). A green tick appears when it's connected.
5. *Optional:* to also pick albums you've shared by link, create a **Website plugin** key in WebPhoto under **Settings → API keys** and paste it into the settings page. (That kind of key can only list albums you already share, so a hacked website can't see the rest of your library.) Public galleries work without it.

**Updates:** from version 1.2.0 on, new versions show up in WordPress like any other plugin update (Plugins screen and Dashboard → Updates), with **Update now** and optional **Enable auto-updates**. To check right away, click **Check for updates** under the plugin's name (1.2.2+) or **Check again** under Dashboard → Updates. On 1.1.1 or earlier, update once by hand: download the zip again, upload it the same way, and choose **Replace current with uploaded**.

Your WebPhoto server needs a version from December 2026 or later; older versions don't let other sites show their photos.

## Add photos to a page

- **Block editor:** add the **WebPhoto Gallery** block and click **Choose from WebPhoto**.
- **Classic editor:** click **Add WebPhoto** next to Add Media.

Pick an album, then **Add album** for the whole thing, or **Choose photos** and click the ones you want in the order you want. Whole albums update by themselves when you add photos in WebPhoto. To frame a chosen photo (move it and zoom in or out), click it in the row of chosen photos at the bottom of the picker.

Each album's sharing settings in WebPhoto decide what visitors see (dates, captions, file names, downloads). Password-protected albums can't be shown on your site; visitors get a link to open them on WebPhoto instead.

More detail, including the shortcodes the picker writes for you, is in [webphoto-gallery/readme.txt](webphoto-gallery/readme.txt).

The download is rebuilt automatically from the [`webphoto-gallery`](webphoto-gallery) folder whenever it changes.
