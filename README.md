# WebPhoto

A self-hosted, Google Photos–style library that runs in a container and keeps
your originals on a NAS over **SMB/CIFS**, with a two-tier render cache so
browsing stays fast even when the NAS is slow (or briefly offline).

## Features

| Area | What you get |
|---|---|
| **Library** | Timeline grouped by day with a justified grid, infinite scroll, multi-select (click, shift-click range, select day, Ctrl/⌘-A), favorites, archive, trash with undo and auto-purge, search by file name, camera, lens, description, album, tag, person, place or year, plus filters (tag, person, country, town, camera, type, date range, favourites) that live in the URL so you can bookmark them |
| **Upload** | Drag-and-drop anywhere or pick files, 3 parallel uploads with progress, SHA-256 de-duplication, EXIF capture date, camera and GPS extraction |
| **Viewer** | Full-screen viewer, progressive loading, zoom and pan (click, wheel, drag), swipe on touch, slideshow, info panel (EXIF, map link, albums, NAS path), editable descriptions, keyboard shortcuts (← → F E I Space Del Esc) |
| **Editing** | Non-destructive: crop with aspect presets, rotate, flip, brightness, contrast, saturation, warmth, 10 filters. The preview uses the same colour math as the server, so what you see is what you save. Originals are never modified, and you can revert at any time. |
| **Sizing / export** | Download the original, or a rendered copy at full, 2048 px, 1080 px or a custom width, as JPEG, WebP, PNG or AVIF with adjustable quality. Albums and selections download as zip files. |
| **Albums** | Create, rename, add descriptions, pick a cover, add from a picker or upload straight into an album. The owner's name on an album can be changed to another person here, for one album or many at once (admins, or the album's owner) |
| **Sharing** | Each album can be **Private**, **Anyone with the link**, or **Public gallery**. Public galleries get a readable address like `/g/summer-trip`; "anyone with the link" albums keep an unguessable token. Visitors who aren't signed in land on the public galleries at `/`, with a **Sign in** button for the private library. If nothing is public, `/` goes straight to sign-in. Links can have a password, an expiry date and a downloads on/off switch, and can be reset. Each shared album also chooses which photo details viewers see: date taken and captions (on by default), file names, camera & settings, and location (off by default). Unless location is shown, visitors' downloads (single files and "Download all") and videos have it removed, along with the rest of the embedded metadata; signed-in admins still download the originals. You can also share with other users on the server as *viewer* or *contributor*. |
| **Security** | bcrypt passwords, two-step sign-in with an authenticator app or passkeys, one-time recovery codes, passwordless passkey sign-in, optional "require two-step for everyone" policy, per-account brute-force backoff on every secret (passwords, codes, PINs, share passwords, app passwords, API keys), HttpOnly SameSite session cookies stored hashed, session list with remote sign-out, CSRF header check, strict CSP and Helmet headers, path-traversal guards, audit log. See [Security](#security). |
| **Smart search** | Local AI search: type “dog on the beach” or “snowy mountains” and get matching photos, even with no tags or captions. Runs fully offline in a separate `webphoto-ml` container using the CLIP model. Exact text matches (file name, camera, album) come first. |
| **Formats** | JPEG, PNG, WebP, AVIF, GIF, TIFF, **HEIC/HEIF** (iPhone, decoded in-process) and **camera RAW** (CR2, CR3, NEF, ARW, DNG, RAF, ORF, RW2 and more; embedded preview, or full decode with dcraw). Decoded sources are cached. |
| **Video** | MP4, MOV, WebM, MKV, AVI, M4V, 3GP… Poster frames, duration, rotation and GPS from ffprobe; streaming with seeking; videos browsers can't play are converted to H.264 in the background and cached. Videos view and video search. |
| **Places** | Map of everything with a location (Leaflet, clustered thumbnail markers), with an "In this area" grid that follows the map. GPS positions are turned into town, region and country names offline (no lookups leave your server), shown in the info panel and searchable |
| **Tags** | Your own labels: add them in a photo's info panel or to a whole selection, search and filter by them, and rename, merge or delete them in Settings |
| **Folders** | Browse the library the way it is laid out on the NAS, folder by folder |
| **Duplicates** | Finds exact and near-identical copies (resized, re-encoded or converted) and bursts of almost-identical shots. Pick the keeper, or accept the suggestions for all groups; albums, favourites, captions and locations are merged into the photo you keep |
| **Live Photos** | An iPhone Live Photo's still and motion clip are paired into one item; the clip plays when you open the photo or hold the LIVE button |
| **XMP sidecars** | Optional (Admin → Overview): captions, tags, favourites, albums, dates and places written to a standard `.xmp` file beside each original, named `photo.jpg.xmp`, the style darktable, digiKam and Immich read (Lightroom uses a different naming and isn't supported). Existing sidecars from other apps are read on import and never overwritten |
| **API keys** | Read-only or read-and-write keys for scripts and other apps (`Authorization: Bearer wpk_…`), with optional expiry. Keys can't reach the locked folder, admin or account settings |
| **People** | Local face detection and grouping (InsightFace in the `webphoto-ml` container). Name, merge, hide and fix groups; search by person name. |
| **Memories** | "On this day" stories from earlier years and a daily "Revisit <month>", played as full-screen stories with a Ken Burns effect |
| **Comments & likes** | In shared albums, members can like photos and comment on photos or the album; an Activity feed per album |
| **Locked folder** | PIN-protected folder (bcrypt PIN, 10-minute unlock, rate limited). Locked items are hidden from the timeline, search, albums, map, memories and shares, and deleting them is permanent. |
| **Auto-enhance** | One click picks brightness, contrast, warmth and saturation from the photo's histogram; it stays an ordinary, revertible edit |
| **Phone backup** | WebDAV endpoint (`/dav`) with per-device app passwords for automatic background backup apps, browser backup of a folder with skip-already-uploaded, an installable PWA that accepts photos from the share sheet, and auto-import of watched NAS folders |
| **Admin** | NAS health (online, read-only or offline, free space), cache stats and clear, user management (roles, disable, reset password or two-step sign-in), Security tab (two-step policy, blocked sign-in attempts, proxy/IP check), in-place import of photos already on the NAS, audit log |
| **Analytics** | **Admin → Analytics** shows what visitors look at: views of public and link-shared albums, the gallery list, photos opened, downloads, and albums shown on other websites through the WordPress plugin (with the site and page). It shows views over time, the most-opened photos and albums, where visitors came from (direct, search, social media, other sites), devices and countries. Admins also see view counts on album pages and in a photo's Info panel. Everything stays on your server: no tracking scripts, and no IP addresses stored. See [Visitor analytics](#visitor-analytics). |
| **Look** | Four themes, each with light and dark modes (following the system setting) and responsive down to phone size: **Classic** (the original look, and the default), **Lumen** (quiet monochrome), **Gallery** (editorial, serif titles on warm paper) and **Darkroom** (cinematic, bigger photos on near-black). Each person picks theirs in Settings and it follows them to every device; light or dark is per device. Admins set the default theme (Admin → Overview), which visitors to public albums and galleries also see. A theme is one small stylesheet loaded only when in use, applied in the page HTML so there's no flash |

## Architecture

```
 Browser ──HTTP──▶ Node.js (Express)
                    ├── SQLite  (/data, local volume)  users, photos, albums, sessions, audit
                    ├── Cache   (/cache, local volume) LRU disk cache + in-memory LRU
                    │            └─ thumb / preview / full renders (WebP) via sharp/libvips
                    └── NAS     (/photos, SMB/CIFS)    originals/<user>/<yyyy>/<mm>/<file>
```

* **Originals live on the NAS** under readable folders, so the share stays
  browsable without WebPhoto.
* **The database never goes on SMB.** SQLite locking over network filesystems
  is unreliable, so `/data` is a local volume. Back it up along with the NAS.
* **Caching:**
  * Renders are keyed by photo and edit version, so edits invalidate cleanly
    and HTTP responses can be `immutable`.
  * The disk LRU is bounded by `CACHE_MAX_MB` and keeps its index across
    restarts. A memory LRU (`MEM_CACHE_MB`) holds hot thumbnails.
  * Identical in-flight renders are coalesced, and a concurrency queue
    (`RENDER_CONCURRENCY`) protects the NAS.
  * Thumbnails are rendered from the local upload temp file, so the NAS is
    not read back right after an upload.
  * Viewer-size previews are pre-generated in the background
    (`PREWARM_PREVIEWS`): new uploads and edits first, then the rest of the
    library, newest first. The worker only runs while nothing interactive is
    rendering, and stops once the cache is `PREWARM_MAX_PERCENT` full, so it
    never pushes out images people are viewing.
* **NAS safety:** on first start WebPhoto writes a `.webphoto-storage` marker
  to the share. If the share is not mounted, or a different one is, it goes
  into storage-offline mode instead of writing into the container:
  * uploads and edits pause and a banner is shown;
  * cached photos stay viewable;
  * it checks again every 30 s and recovers on its own.

## Quick start (Docker)

```bash
cp .env.example .env      # set NAS_HOST, NAS_SHARE, NAS_USER, NAS_PASSWORD
docker compose up -d --build
```

Open `http://<host>:8080` (or your `WEBPHOTO_PORT`) and create the administrator account.

**Prebuilt images.** Every push to `main` publishes `ghcr.io/<owner>/webphoto`
and `ghcr.io/<owner>/webphoto-ml` (amd64 and arm64) through GitHub Actions. On a
server that can't build images (no git or buildx), replace each service's
`build:` line with `image: ghcr.io/<owner>/webphoto:latest` (and
`…/webphoto-ml:latest`), then `docker compose pull && docker compose up -d`.
The images are also rebuilt from scratch every Monday with the latest Debian and
Node security fixes, so pull now and then even when the code hasn't changed.

**Update notices.** When a newer image has been published, administrators see
"Update available" in the sidebar and in **Admin → Overview**. WebPhoto asks the
image registry twice a day which build is newest, sends nothing about your server
or library, and never installs anything itself. Set `UPDATE_CHECK=false` to turn it
off. If you publish your own fork, set `UPDATE_IMAGE=<owner>/webphoto`.

### SMB/CIFS options

**Already mounted by your platform?** (for example a hosting panel's built-in
SMB mount): mount the share at **`/photos`** in the container and keep `/data`
and `/cache` on normal local persistent storage. Use
`docker-compose.premounted.yml` with `NAS_VOLUME` set to the name of the Docker
volume that holds the share (and `WEBPHOTO_PORT` for a host port other than
8080), or in a platform UI just set:

| Setting | Value |
|---|---|
| Image | `webphoto:latest` (built from this repo) |
| Port | container `8080` (publish on any host port) |
| NAS mount | your share → `/photos` (read-write) |
| Volumes | `/data` and `/cache` on local persistent storage |
| Env (if writes fail) | `PUID` / `PGID` = owner uid/gid of the mounted files |

On first start WebPhoto writes a `.webphoto-storage` marker to the share. If
the platform later starts the container before the mount is ready, WebPhoto
waits in storage-offline mode and recovers on the next 30-second check, so it
never writes into the empty mount point. Admin → Overview shows the storage
status, including permission problems.

Other ways to connect the share:

1. **Docker CIFS volume (recommended)**, in `docker-compose.yml`. Docker mounts
   `//NAS_HOST/NAS_SHARE` at `/photos`, and the container needs no extra
   privileges. Notes:
   * Use the NAS IP address if name resolution fails.
   * Avoid commas in the password.
   * Set `SMB_VERSION` to `2.1` or `1.0` for old devices.
2. **Mount inside the container**, in `docker-compose.smb-direct.yml`. The
   entrypoint mounts the share with `mount.cifs`, using a temporary
   credentials file, then drops to the unprivileged `node` user. This needs
   `cap_add: SYS_ADMIN, DAC_READ_SEARCH`.
3. **Host mount**: mount the share on the host (for example in `/etc/fstab`)
   and bind it in with `- /mnt/nas/photos:/photos`.

The app runs as UID/GID 1000 inside the container, and the CIFS options map
the share's files to that user.

### HTTPS / reverse proxy

Put WebPhoto behind Caddy, Traefik, nginx or Nginx Proxy Manager with TLS, open it
once through the proxy, then go to **Admin → Security → Reverse proxy and HTTPS**. It
shows the proxy the requests come through; click **Trust** (no restart needed). The
server then sees each visitor's real IP, so rate limits, sign-in blocks and the audit
log work per visitor, and it knows which visits used HTTPS. If the proxy's address can
change (a Docker container), enter its network instead, e.g. `172.18.0.0/16`. Don't
trust a proxy if the app's port is also reachable directly from outside: anyone could
then fake their IP with `X-Forwarded-For`. The server logs a warning while requests
arrive through a proxy it doesn't trust.

Secure cookies and HSTS switch on by themselves for HTTPS visits, so the same app keeps
working over plain HTTP on your LAN. `COOKIE_SECURE=true` forces them on for every
visit (plain-HTTP sign-in then stops working). `TRUST_PROXY` (a hop count, `true`, or
IPs/subnets) overrides the admin setting when set. HTTPS is
also what makes passkeys work (see [Security](#security)). For large uploads, raise the
proxy body size limit to match `MAX_UPLOAD_MB`, for example
`client_max_body_size 2g`, and turn off request buffering for `/dav` and
`/api/photos/upload` (nginx: `proxy_request_buffering off;`). WebDAV also needs
the proxy to pass the `PROPFIND`, `PROPPATCH`, `MKCOL`, `MOVE` and `COPY`
methods and the `Destination`/`Depth` headers through unchanged.

### Importing an existing photo collection

Go to **Admin → Import**, enter a folder relative to the share root (for
example `Pictures/2019`) and choose whose library it belongs to:

* Files are indexed in place; they are not moved or copied.
* Thumbnails are pre-generated.
* Deleting an imported photo in WebPhoto removes it only from the library,
  never from the NAS.

## Configuration

All settings are environment variables; see `.env.example`.

| Variable | Default | Purpose |
|---|---|---|
| `STORAGE_ROOT` | `/photos` | NAS mount point for originals |
| `CACHE_DIR` | `/cache` | Render cache (local disk or tmpfs) |
| `DATA_DIR` | `/data` | SQLite database and server secret |
| `CACHE_MAX_MB` / `MEM_CACHE_MB` | `5120` / `128` | Cache budgets |
| `PREWARM_PREVIEWS` / `PREWARM_MAX_PERCENT` | `true` / `80` | Background preview pre-generation, and how full the disk cache may get from it |
| `RENDER_CONCURRENCY` | CPU count (≤ 8) | Parallel renders |
| `MAX_UPLOAD_MB` | `2048` | Per-file upload limit |
| `VIDEO_CACHE_MB` | `10240` | Space for H.264 copies of videos browsers can't play, and for the location-free copies visitors to shared albums get |
| `UPDATE_CHECK` / `UPDATE_IMAGE` | `true` / `prezmc/webphoto` | Tell administrators when a newer image has been published, and which `ghcr.io` image to look at |
| `FACES` | `true` | Face grouping (needs the ML service) |
| `MAP_TILE_URL` / `MAP_ATTRIBUTION` | OpenStreetMap | Tile server for the Places map |
| `TRASH_DAYS` | `30` | Auto-purge of trashed photos |
| `SESSION_DAYS` | `30` | Sliding session lifetime |
| `TRUST_PROXY` | `false` | Trusted reverse proxies (hop count, `true`, or IPs/subnets). Overrides **Admin → Security**, where you can set it without a restart |
| `GEOIP_DB` | *(bundled)* | Country database for visitor analytics, in MaxMind `.mmdb` format. The Docker image includes DB-IP Lite, downloaded at build time; without one, analytics show no countries |
| `COOKIE_SECURE` | `false` | Force Secure cookies and HSTS on every visit. Otherwise they're on for HTTPS visits only |
| `WEBAUTHN_RP_ID`, `WEBAUTHN_ORIGINS` | empty (from the request) | Passkey site name and allowed origins, for apps reached under several names |
| `APP_SECRET` | generated | Signs share-unlock cookies (stored in `/data/secret.key` otherwise) |
| `ML_URL` | empty (off); compose sets `http://webphoto-ml:3003` | Smart-search ML service |
| `ML_API_KEY` | empty | Shared secret with the ML service |
| `ML_INDEX_CONCURRENCY` | `2` | Photos embedded in parallel |
| `ML_MODEL` (ML container) | `Xenova/clip-vit-base-patch16` | CLIP model |

## Security

### Two-step sign-in

Each user can turn it on under **Settings → Two-step verification**, with either
or both of:

* **An authenticator app** (1Password, Google Authenticator, Authy…): scan the QR
  code and confirm one code. Codes can't be reused.
* **Passkeys** (see below). A passkey counts as a second step too.

Turning on the first method shows **ten recovery codes** once. Each signs you in
once if your phone and passkeys are out of reach. They're stored hashed, and
**Get new codes** replaces them. Signing in with a password then asks for a code,
a passkey or a recovery code.

Adding or removing sign-in methods, app passwords or API keys asks you to confirm
it's you, unless you signed in or confirmed within the last 15 minutes. With
two-step verification on, you confirm with your password plus a code, or with a
passkey. That way a stolen session cookie, even with the password, can't quietly
add its own way back in.

Administrators can:

* **Require two-step verification for everyone** (Admin → Security). People without
  it are asked to set it up at their next sign-in and can't reach anything else
  until they have. Until then their API keys and WebDAV app passwords are refused
  too, so phone backup pauses until they set it up. You need two-step sign-in on
  your own account before you can turn this on.
* **Reset two-step verification** for a user who lost their phone (Admin → Users).
  This removes their authenticator app, passkeys and recovery codes, signs them
  out everywhere, and stops their browsers counting as known devices.
* **Reset a user's password.** This also revokes the user's sessions, app passwords
  and API keys.

### Passkeys

Under **Settings → Passkeys** you can add several passkeys (phone, laptop,
security key), name them, see when each was last used, and remove them. A passkey
can sign you in on its own (**Sign in with a passkey**, no username or password),
or serve as the second step after your password.

Browsers only allow passkeys on a **secure** site with a **host name**:

| How you open WebPhoto | Passkeys |
|---|---|
| `https://photos.example.com` (e.g. via Nginx Proxy Manager) | ✅ |
| `http://localhost:8181` on the server itself | ✅ |
| `http://192.168.1.20:8181` or `http://photos.lan:8181` | ❌ The browser turns them off; the sign-in page and Settings say why |

A passkey is tied to the host name it was created on (the "RP ID"). One created at
`http://localhost` won't work at `https://photos.example.com`, so add passkeys once
HTTPS is set up. If you reach the app under several names on one domain, set
`WEBAUTHN_RP_ID` (e.g. `photos.example.com`) and list every origin in
`WEBAUTHN_ORIGINS`. Behind a proxy, trust it in **Admin → Security** so the
server sees `https://`. WebPhoto uses [SimpleWebAuthn](https://simplewebauthn.dev) and doesn't
contact any outside service.

### Brute-force protection

Every guessable secret has a per-account backoff:

* passwords
* authenticator codes and recovery codes
* passkey attempts
* locked-folder PINs
* share-link passwords
* WebDAV app passwords
* API keys

After a few failures from one source (5 for passwords and codes), each further
failure doubles the wait, up to 15–60 minutes. A correct attempt resets that
source's counter.

To stop an attacker from locking the real user out, a browser that has signed in
to the account before carries a signed device cookie. That browser has its own
counter, and is exempt from the account-wide limit, which only counts failures
from unknown browsers and IPs. A password change or an admin reset revokes these
device cookies. Each attempt is counted before the (slow) password check runs,
so firing many guesses in parallel doesn't get round the backoff. Per-IP rate
limits stay in place as a backstop.

Two limits to know about:

* Many failures from anywhere can block a password-protected share link for
  every visitor, for up to an hour.
* Someone signing in from a new device while the account is under attack may
  have to wait, or use a browser they've signed in with before.

**Admin → Security** shows current blocks and recent failed attempts, and lets
you lift a block. Failures and blocks are also recorded in the audit log.

### Other protections

* Sessions and API keys are stored only as hashes.
* State-changing API calls need the `X-WebPhoto` header, a CSRF guard that
  browsers can't send cross-site.
* API keys are refused by the admin, account-security, locked-folder and
  key-management routes, whatever the URL's letter case.
* Visitors to shared albums get photos with the edits applied and videos copied
  without metadata when the share hides location, one at a time or as a zip. If a
  file can't be cleaned it is left out, never sent as it is. People with an account
  on the server download the originals from the library, and admins from shared
  pages too.
* Zip downloads strip folder names from entries.
* ffmpeg only reads local files with known video formats, so a crafted "video"
  can't make the server fetch URLs.
* Files shared into the installed app from other websites are backed up only
  after you confirm.

## Local development

```bash
npm install
npm run dev        # http://localhost:8080; data goes in ./data
```

## Smart search (local AI)

Smart search runs entirely on your own hardware. No photo or query leaves
your network.

* **How it works.**
  * The `webphoto-ml` container runs the CLIP model on the CPU (ONNX Runtime).
  * WebPhoto sends each photo's thumbnail to it once and gets back a
    512-number "embedding". Embeddings are stored in the database on `/data`.
  * When you search, your text is turned into an embedding and compared with
    every photo.
  * Edited photos are re-indexed automatically.
* **Models.**
  * `Xenova/clip-vit-base-patch16` is the default and the more accurate one
    (about 600 MB).
  * `Xenova/clip-vit-base-patch32` is about 2× faster and a bit less accurate.
    Set it with `ML_MODEL`, then use **Admin → Smart search → Rebuild index**.
* **Resources.**
  * Expect 1–2 GB of RAM in the ML container.
  * Indexing takes roughly 50–200 ms per photo on a modern CPU, so 10,000 photos
    take about 10–30 minutes, once.
  * Progress is shown under **Admin → Overview**.
* **First start.**
  * The model downloads from Hugging Face into the `webphoto-models` volume.
  * For a server with no internet access, bake it into the image instead:
    `docker build --build-arg BAKE_MODEL=true -t webphoto-ml:latest ml/`
* **On a platform that runs containers separately.**
  * Deploy `ml/` as a second container.
  * Point WebPhoto's `ML_URL` at it, for example `http://webphoto-ml:3003`.
    Both containers must share a network.
  * Set the same `ML_API_KEY` on both containers if anything else can reach the
    ML container.
* **Turning it off.** Remove the `webphoto-ml` service and set `ML_URL=` to
  empty. Search falls back to plain text matching.

## Phone auto-backup

WebPhoto offers a WebDAV server at `/dav`, which the common photo-backup apps
can upload to in the background:

1. In WebPhoto go to **Backup → Add phone** and create an app password for the
   device. It is shown once; it can't sign in to the web app and can be revoked
   at any time.
2. In the backup app (for example **PhotoSync** on iOS and Android,
   **FolderSync** or **Autosync** on Android), add a WebDAV target:
   * URL: `https://photos.example.com/dav/`
   * User: your WebPhoto user name. Password: the app password.
3. Turn on auto-transfer. Uploads go through the normal import: duplicates are
   skipped, dates and GPS come from the file, and videos are processed.

Notes:

* Deleting files in the backup app's WebDAV view never deletes photos from the
  library; the DAV folder tree is only a listing of what was uploaded.
* Use HTTPS (see the reverse-proxy section). Phones won't keep backing up
  reliably to a plain-HTTP address, and app passwords travel with every request.
* The web app is an installable PWA. On Android, "Share → WebPhoto" sends photos
  straight to the Backup page. The browser backup on that page hashes files
  locally and uploads only the ones the library doesn't have.
* **Auto-import folders** (Admin → Import) re-scan NAS folders on
  a schedule. Point one at the folder your phone's NAS app already syncs to.

## Moving from Google Photos

1. At [takeout.google.com](https://takeout.google.com), deselect everything, select
   **Google Photos**, and export as **.zip** in **50 GB** parts. Google emails you
   when it's ready (hours to a day).
2. Open **Admin → Import → Import from Google Photos** and choose where the export is:
   * **On this computer:** pick the zip files (select all the parts at once) or the
     extracted Takeout folder. Your browser reads the export and uploads one photo at
     a time; nothing has to be unzipped or copied to the NAS first. Keep the tab open
     while it runs. If it stops, pick the same export again and it carries on.
   * **On the NAS:** copy the zip files, as they are, into a folder on the share
     (e.g. `Imports/Takeout`) and enter that folder. Best for very large libraries:
     the server does the work and no browser has to stay open.

What happens:

* **Copied once:** every photo and video is copied into the library once. Takeout
  repeats a photo in each album folder it's in; those copies are recognised as the
  same file.
* **Details from Google's JSON:** each file's JSON fills in what the file itself
  lacks: date taken, location, description, favourite, archived. The file's own
  details are never overwritten. Items in Google's trash are skipped.
* **Albums:** Google albums are recreated with their titles and descriptions. An
  album that already exists with the same name is reused.
* **Edits and Live Photos:** Google's `-edited` copies are skipped unless you switch
  them on. Live Photo clips are kept and paired with their photos (switch off to skip).
* **Safe to repeat:** the import can be stopped and run again. Files imported
  before are skipped, and photos you've since deleted are not brought back.

Only what Google kept can be exported: items uploaded in "Storage saver" quality
have no full-resolution original.

## Show galleries on a WordPress site

The **WebPhoto Gallery** WordPress plugin puts your public and link-shared albums on a WordPress site as a photo grid with a lightbox. You pick albums, or individual photos, from their pictures; no links or codes to copy.

1. Download **[webphoto-gallery.zip](https://github.com/prezmc/webphoto/releases/download/wordpress-plugin/webphoto-gallery.zip)** (don't unzip it).
2. In WordPress: **Plugins → Add New Plugin → Upload Plugin**, choose the zip, **Install Now**, **Activate**.
3. **Settings → WebPhoto Gallery**: type your WebPhoto address.

Then add the **WebPhoto Gallery** block to a page and click **Choose from WebPhoto**. Details are in [wordpress-plugin](wordpress-plugin/).

## Visitor analytics

**Admin → Analytics** counts what people who aren't signed in see; your own and your family's browsing is never recorded.

- **What counts:** opening a public or link-shared album, the public gallery list, opening a photo in the viewer, downloads, and albums shown on another website with the WordPress plugin (1.11.0 or later adds the page and which photos were opened in its lightbox).
- **Where from:** the site that linked to WebPhoto (search engines and social media are grouped), the embedding website and page, the device type, and the country. Countries come from the DB-IP Lite database bundled in the image ([CC BY 4.0](https://db-ip.com)) and are looked up on your server.
- **Privacy:** no IP addresses are stored. A visitor is a hash of their address and browser, with a salt that changes daily and is then thrown away. They can be counted once a day but not followed across days. Browsers that send Do Not Track or Global Privacy Control are counted as a view, with no other details kept. Bots and link previews are ignored. Only admins can see analytics.
- **Retention:** detailed events are kept for 90 days by default (adjustable). After that they're folded into daily totals per photo, album and source. You can turn analytics off or delete all of it in the same tab.
- **Speed:** views are written in batches in the background and never slow a page down.

Browsers cache embedded thumbnails for an hour, so a visitor reloading a WordPress page within the hour isn't counted twice.

## Faces, map and privacy

* **Faces.** Detection and grouping run entirely in the `webphoto-ml`
  container (InsightFace `buffalo_l`: SCRFD detection + ArcFace embeddings,
  about 190 MB, downloaded on first start or baked in with `BAKE_MODEL=true`).
  Groups are shown once a face appears in two or more photos. The `buffalo_l`
  weights are licensed by InsightFace for **non-commercial use only**; set
  `FACES=false` to switch the feature off.
* **Map tiles** are loaded by the viewer's browser from `MAP_TILE_URL`
  (OpenStreetMap by default). The tile server sees which map areas are viewed
  and the viewer's IP, never photos or exact photo coordinates. For heavy use,
  or to keep this inside your network, run your own tile server and point
  `MAP_TILE_URL` at it. Public shared pages never show a map or GPS.
* **Locked folder.** Set a PIN under Locked folder (your account password is
  required). Locked photos live on the NAS like any other photo; the lock hides
  them inside WebPhoto and is not file encryption.

* **Place names** come from [GeoNames](https://www.geonames.org/) (towns of
  1,000+ people, CC BY 4.0), bundled in `server/data/places.tsv.gz`. The nearest
  town within 40 km is used.

## Backups

* Back up `/data`, which holds the database: albums, edits, users and sharing.
* Your NAS holds the originals.
* `/cache` can always be thrown away.

## Limits and roadmap

* Not built yet: shared partner libraries and printing.
* Videos can't be edited: crop, adjustments, filters and auto-enhance apply to
  photos only.
* RAW files without dcraw use the camera's embedded JPEG preview, which on some
  older cameras is smaller than full resolution.
* **Any x86-64 CPU.** On Intel/AMD the images compile libvips (sharp's image
  library) for baseline x86-64 instead of using sharp's prebuilt binaries, which
  need an x86-64-v2 CPU. So they also run on older CPUs and on VMs with a generic
  CPU type, and libvips still uses SSE4/AVX2 where the CPU has them. On Proxmox,
  setting the VM's **Processor → Type** to `host` (or `x86-64-v2-AES` or newer,
  then a full stop and start) is still worthwhile: it gives the AI container AVX,
  which makes smart search and face grouping much faster.
* Face grouping needs a moderately powerful CPU for large libraries; indexing
  runs in the background, one photo at a time.
