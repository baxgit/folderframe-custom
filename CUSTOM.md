# FolderFrame custom build

This is `baxgit/folderframe-custom`, a fork of [The-Grog/FolderFrame](https://github.com/The-Grog/FolderFrame)
tuned for use as a **family photo frame**: a Synology NAS holds the photos, and a Raspberry Pi (or any browser)
shows them full screen.

Branch **`custom`** is upstream **FolderFrame v0.10.1** plus a small set of changes to two files, `app.js` and
`styles.css`. Everything else (the web server, thumbnail maker, HEIC handling, all upstream options and
documentation) is unchanged. The upstream README and docs still apply; this page covers only what is different.

The `main` branch is meant to stay a clean copy of upstream, so new releases can be merged in.

## What is different

### Options (add to the page URL)

| URL option | What it does |
|---|---|
| `blur=soft` | Fills the empty sides of photos that don't fill the screen (portrait photos on a landscape screen) with a **heavily blurred, darkened** copy of the photo: a calm wash of colour. |
| `blur=kiosk` | The same idea with a **lighter, sharper** blur, so the sides keep recognisable shapes from the photo. Closer to the look of Immich Kiosk. |
| `bluramount=<0-100>` | Blur strength in pixels, for either mode. Defaults: 28 for `soft`, 10 for `kiosk`. |
| `fade=<milliseconds>` | A **true crossfade** between photos, for example `fade=1500`. Upstream clears the old photo before the next one appears, which shows a black gap. With this option the old photo fades out while the new one fades in. Maximum 10000. Ignored if the system's "reduce motion" setting is on. |
| `clock=br` (add `&convertedonly=1` to hide videos until converted) | A small **clock** over the photo, in the bottom right. Also `tr`, `tl`, `bl`; `clock=1` means bottom right. |
| `clockfmt=12` | Use 12-hour time ("9:30 pm") instead of the default 24-hour ("21:30"). |
| `newest=<N>` | **Newest photos first.** Each round of the shuffle starts with the `N` most recent photos, newest first, then continues with everything else in random order. When every photo has been shown a new round starts and the newest lead again. For example `newest=20&shuffle=1`. Maximum 1000. Turns on upstream's "newest" sorting by itself. Without shuffle (`shuffle=0`) this is simply newest-to-oldest. |
| `pair=1` | **Two portrait photos side by side.** When a portrait photo comes up, a second portrait photo is shown beside it so the screen is used well. Landscape photos, square photos, GIFs and videos are shown alone. See "How pairing works" below. |
| `caption=location` | A small **place-name caption** with a map-pin icon, for example "Keswick, England" or "Paris, France", taken from the GPS position stored inside the photo. Photos without GPS show no caption. See "How the location caption works" below. |
| `captionpos=bl\|br\|tl\|tr` | Corner for the caption. The default is bottom left, or bottom right if the clock is already bottom left. |

The clock shows the time of the device running the browser (the Pi), so set that device's time zone correctly.
It is not clickable and updates once a minute.

Example for a photo frame:

```
http://<nas-ip>:8088/?album=Library&tv=1&interval=10&remember=0&blur=kiosk&fade=1500&clock=br
```

(`album`, `tv`, `interval` and `remember` are upstream options; see upstream `CONFIGURATION.md`.)

### How pairing works (`pair=1`)

- The shape of each photo is read from its server-made WebP copy (small and already rotated correctly), so it
  needs the thumbnails to exist (`FOLDERFRAME_THUMBNAIL_SIZE` about `2048`). If a copy is missing or smaller than
  the screen the original file is used instead. HEIC photos have no such fallback and are shown alone until their
  copy exists.
- The two photos are drawn onto one picture, then shown like any other photo, so blur, crossfade, clock and
  caption all work as normal. The title bar shows both file names; the download and copy buttons act on the first.
- **In order** (no shuffle): the partner is the next photo in the folder if it is portrait too. The last photo
  of the folder is never paired with the first.
- **Shuffled**: the partner is picked at random from photos not yet shown this round (with `newest=N`, the newest
  unshown portrait first), and counts as shown so it doesn't come round again straight away.
- **Next** skips over the partner. **Previous** goes back to the whole pair.
- If a shuffled portrait finds no portrait partner among the 8 photos checked, it is shown alone.

### How the location caption works (`caption=location`)

- The browser reads the GPS position from the photo file itself. JPEG, HEIC/HEIF and AVIF are understood; PNG,
  WebP, GIF and video are not. Only the first 128 to 256 KB of each file is requested, not the whole photo.
- The position is turned into a name by an **offline list** of about 144,000 towns and villages
  (`vendor/places.json`, 3.2 MB, loaded the first time it is needed). Nothing is sent to any online service.
- The name is the **nearest listed place within 50 km**, written "Town, Region" in the UK, USA, Canada, Australia
  and New Zealand, and "Town, Country" elsewhere. Open countryside or sea more than 50 km from any listed place
  shows no caption.
- The caption changes at the same moment as the photo, not before: the place is looked up while the photo loads,
  and shown once the photo is on screen. It is cleared while a video plays or an error is shown.
- With `pair=1` a pair shows both places, joined by a dot, or one name if they are the same.
- The place data is from [GeoNames](https://www.geonames.org/) (CC BY 4.0); see `THIRD_PARTY_NOTICES.md`. It is a
  2015 snapshot, which is fine for towns. To rebuild it, see the header of `custom/tools/build_places.py`.
- The photo frame needs the original files to still contain their location. Photos exported or shared from some
  apps have it removed, and `.MOV` or screenshot files never have it.

### Always on (no option needed)

- **Live Photos.** An iPhone Live Photo is stored as a still (`IMG_1234.HEIC`) plus a short clip
  (`IMG_1234.MOV`). Upstream lists both as separate items, so each Live Photo appears twice. This build hides the
  `.mov` when a still image with the same name is in the same folder (an edited `IMG_E1234` still counts as `IMG_1234`), or when both names carry a
  date-time stamp (`IMG_20260903_120446`, from Synology Photos' "Rename by Date Taken") within 2 seconds of each other.
  Other stand-alone videos are not affected.
  Some tools also save the video half of a Live Photo under an **image name** (`IMG_1234.HEIC` that is really
  QuickTime video). Those have no picture to preview, so the library showed "Preview unavailable", and the
  slideshow played them as "Live Photo motion". This build recognises them by their contents (the first 64
  bytes of the file) and leaves them out: a library tile whose preview fails is checked once and hidden if it is
  video, and the slideshow skips the file the first time it meets one. If a folder holds nothing else, they are
  shown as before. Nothing is deleted or changed on the NAS.
- **Fast HEIC display.** Chrome on Linux cannot display HEIC, so upstream downloads the original, loads a 3 MB
  decoder and converts it in the browser, which shows "Preparing HEIC image..." for several seconds on the first
  photo. This build shows the server-made **WebP copy** instead when it is large enough for the screen, and falls
  back to the upstream route if the copy is missing or too small. On 12-megapixel test photos in desktop Chrome
  the first display dropped from about 1.7 s to 0.2 s and later photos from about 0.7 s to 0.01 s. It needs
  `FOLDERFRAME_THUMBNAIL_SIZE` set to about `2048` (see below).
- **Named failed previews.** In the library (grid) view a tile whose preview cannot be loaded says "Preview
  unavailable" as before, and now also shows the file's name underneath, so it can be traced.
- **Quieter loading note.** The "Loading image..." note no longer flashes for every photo. It only appears if a
  load is still running after 2.5 seconds, and never in TV mode (`tv=1`).

## Running it on a Synology NAS

`custom/compose.yaml` is a ready-made Container Manager project. It pulls the published image
`ghcr.io/baxgit/folderframe-custom:latest`, so no files need to be copied onto the NAS.

1. In File Station, create `/volume1/docker/folderframe/config` (holds thumbnails and app data).
2. In `custom/compose.yaml`, set the photos path to your photo folder. It is mounted read-only, so the app can
   never change your photos.
3. In Container Manager, create a project from that file and start it. The app is on port 8088.

Settings that matter for this build:

| Setting | Value | Why |
|---|---|---|
| `FOLDERFRAME_THUMBNAIL_SIZE` | `2048` | Makes the WebP copies big enough for the fast HEIC route. If you change this on an existing install, delete the contents of the `thumbnails` folder inside `config`; existing copies are not rebuilt at the new size. |
| `FOLDERFRAME_MANIFEST` | `false` | Lets the browser notice new photos automatically (the published-manifest mode suspends Auto Refresh). |
| `FOLDERFRAME_MANUAL_REFRESH` | `false` | Same reason. |
| `FOLDERFRAME_THUMBNAIL_INTERVAL` and the two `..._REFRESH_INTERVAL` values | `60` | New photos and their copies are picked up about once a minute. |

Photos added in the last minute or so use the slower HEIC route until their WebP copy exists.

## How the image is built

The published image is **not** built from source. `custom/Dockerfile` starts from the stock upstream image
(`thegrog/folderframe`, pinned by digest so it can't change unexpectedly) and copies our `app.js`, `styles.css` and
`about.js` over the originals, adds `vendor/places.json` (the place-name list), and the `build-info.json` the
workflow stamps with the build's version.

`.github/workflows/custom-image.yml` runs on every push to the `custom` branch (or by hand from the Actions tab):

1. checks the syntax of `app.js` and runs the test suites;
2. builds the image for `linux/amd64` (the NAS; the Pi only opens the web page), including `vendor/places.json`;
3. publishes it to GitHub Container Registry as `ghcr.io/<owner>/folderframe-custom`, tagged `latest` and with the
   short commit ID (use that tag to roll back).

The package must be set to **Public** (GitHub profile, Packages, Package settings) so the NAS can pull it without
logging in. It contains no photos or secrets.

To update the NAS after a new build: in Container Manager stop the project, choose Build/Pull, then start it.
`custom/compose.yaml` sets `pull_policy: always` so the `latest` image is downloaded again each time. If a NAS
keeps the old image anyway, pin the tag instead (`image: ghcr.io/baxgit/folderframe-custom:<short commit>`);
a tag it has never seen is always pulled.

**Checking which build is running.** Open the menu in the viewer (or the gallery) and choose **About FolderFrame**.
A custom build shows a version like `v0.10.1+custom.20be422`: the upstream release it is based on, then the first
seven characters of our commit. Compare that with the latest commit on the `custom` branch on GitHub. The link
under it, "Changes in this build", opens that commit. The build workflow writes this into `build-info.json`
(`scripts/write_build_info.py`); if About still says "Development / unknown version" the image is not one of ours.

## Merging a newer upstream release

1. On `main`, pull in the new upstream release; then merge `main` into `custom`.
2. Find our changes with `grep -n "Local patch" app.js` (and in `styles.css`). A header comment at the top of
   `app.js` lists them all. Resolve any conflicts; our additions are self-contained blocks, apart from small edits in
   `scanDirectory`, `setMediaLoading` and `loadMedia`/`showMedia`.
3. In `custom/Dockerfile`, change `UPSTREAM_IMAGE` to the digest of the new upstream image
   (`docker buildx imagetools inspect thegrog/folderframe:<tag>`), choosing the linux/amd64 entry, and set
   `UPSTREAM_VERSION` in `.github/workflows/custom-image.yml` to that release so About shows the right base version.
4. Run the tests (below) and push. The workflow builds the new image.

## Where the changes are

| File | Change |
|---|---|
| `app.js` | All feature code, each block marked "Local patch": `parseBlurSettings`, `setupBlurBackdrop`, `parseFadeMs`, `setupCrossfade`, `parseClockSettings`, `setupClock`, `heicDisplaySource`, the Live Photo filter in `scanDirectory`, the replacement `setMediaLoading`, the `startNativeLoad` wrapper in the image loader, `parseNewestFirstCount`/`pickNewestFirst` (and small edits in `loadConfiguration` and `nextMedia`), the location caption (`gpsFromTiff`, `readPhotoGps`, `lookupPlace`, `setupLocationCaption` and hooks in `showMedia`), and pairing (`resolvePair`, `composePair`, `pairRecord` and edits in `showMedia`, `nextMedia`, `prevMedia`). |
| `about.js`, `tests/about.test.cjs` | The About dialog's link goes to the build's commit in our fork when the version is a `+custom.<commit>` one. |
| `vendor/places.json`, `custom/tools/build_places.py` | Offline place-name list for the caption, and the script that makes it. |
| `tests/fixtures/` | Tiny JPEG and HEIC photos with and without GPS, used by the caption tests (made with Pillow and pillow-heif). |
| `styles.css` | Default styling for the blur backdrop and the crossfade snapshot. The clock is styled inline from `app.js`. |
| `tests/configuration.test.cjs` | New tests for every change above. One existing test was adjusted because the HEIC load now begins after a short asynchronous check when thumbnails are configured. |
| `custom/Dockerfile`, `custom/compose.yaml`, `.github/workflows/custom-image.yml` | Image recipe, NAS project and build workflow. |
| `CUSTOM.md` | This page. |

Run the tests with:

```
node --test tests/configuration.test.cjs tests/resilience.test.cjs tests/about.test.cjs
```

## Known limits

- **Newest** is judged by each file's *modified date* on the NAS (upstream's default). Photos copied or restored
  later can look newer than when they were taken. Upstream's `sortDate=capture` setting is not used by this option.
- `newest=N` has to look up every photo's modified date when the frame starts (upstream does this a few at a
  time, with a time limit), so a very large library can take a little while to settle into the right order.
- Pairing and the caption need the original or WebP copy to be readable by the browser at the time the photo is
  shown; a photo added in the last minute may appear alone or without a caption for one pass.
- The caption is only as precise as the 144,000-place list: a photo in a hamlet shows the nearest listed town.

- Tested in desktop Chrome and with the project's test suite. Behaviour on a Raspberry Pi has not been measured;
  if `blur=kiosk` or the crossfade stutters there, `blur=soft` is lighter and `fade` can be left off.
- The `.mov` filter only pairs a `.mov` with a still of the same name in the same folder. Disguised clips (an image
  name on video contents) are found by looking inside the file, but only when a library preview fails or the
  slideshow reaches the file, so one may flash on the very first pass before it is skipped. The "files" count in
  the library footer still includes hidden clips.
- The blur and crossfade work from the photo the viewer has already decoded. Videos show without a backdrop.
- The upstream base image is pinned, so upstream fixes (including security fixes) only arrive when the pin is updated.

## Licence

MIT, the same as upstream. Copyright of the original project remains with The-Grog; see `LICENSE` and
`THIRD_PARTY_NOTICES.md`.

## Videos that play with a blank picture (HEVC on Pi Chromium)

Raspberry Pi Chromium cannot decode HEVC (the iPhone default). It may play the sound and show nothing, without
raising an error, so the stock fallback never fired. This build treats "metadata loaded but `videoWidth` is 0" as
unsupported and switches to the compatible H.264 stream by itself. It needs `FOLDERFRAME_VIDEO_TRANSCODE: "true"`
(the compose file in this folder sets it). Transcoding is software-only, so large 4K clips may stutter on a small NAS;
iPhone Settings > Camera > Formats > Most Compatible records new videos as H.264 and avoids the transcode.

## No outside requests on first paint

`index.html` no longer links Google Fonts (Rhodium Libre, unused by any stylesheet rule). On a VLAN with no internet that request
blocked the first paint for about 1.6 minutes. The Dockerfile now copies `index.html` over the upstream one.

## Converting videos once, in the background (`custom/converter/`)

Live conversion maxes out a small NAS CPU. The `converter` service in `custom/compose.yaml` runs `convert.sh`
in the `linuxserver/ffmpeg` image. Every few minutes it looks through the Frame folder and, for each video that
a Pi browser cannot play well (HEVC, or wider than 1920 px), writes an H.264 copy that fits the 1280 x 800 screen,
named `<original name>.frame.mp4`, beside the original, at low priority on one CPU thread (`THREADS`). It keeps the original's modified date,
skips Live Photo clips, Synology `@eaDir` folders and files still being uploaded, tone-maps iPhone HDR, and does
not retry a file that failed unless the file changes. Originals are never modified. The viewer hides an original
once its `.frame.mp4` exists (and hides the copy of a Live Photo clip with the clip). To start over, delete the
`.frame.mp4` files. Videos already in H.264 up to 1080p are left alone.

The converter also tidies up: when an original video is deleted from the library, its `.frame.mp4` copy is removed too.
It waits until the copy has been orphaned on two scans in a row (about 5-10 minutes), so a moved folder or a flaky
mount cannot cost you a copy. Only files ending `.frame.mp4` are ever deleted, and only when no video of the same name
sits beside them.

## Hide videos until they are ready: `convertedonly=1`

Add `&convertedonly=1` to the frame's URL. A video is then shown only once its `.frame.mp4` copy exists, so a new
upload that the converter has not reached yet (or one that could not be converted) is hidden instead of failing to
render. To make this work for every video, the converter now also gives videos that already play on the Pi (H.264, up to
1080p) a `.frame.mp4` name, as a hard link (no re-encode, no extra disk space; a plain copy if the link is refused).
Expect a new video to appear after roughly: the upload settling (`MIN_AGE`, 2 min) + the next scan (`INTERVAL`, up to 5
min) + the conversion time. Without the option, nothing is hidden and the old behaviour applies. If the converter
container is stopped, new videos simply stay hidden until it runs again.

## Shut down / restart from the menu: `power=1`

`&power=1` adds "Restart frame" and "Shut down frame" (each with a tap-again-to-confirm) to the viewer menu. They call
a small helper service on the Pi that listens on 127.0.0.1 only; see `custom/pi/INSTALL.md`. `&powerport=` changes the
helper's port (default 8099). Off unless `power=1` is in the URL.

## Touch-friendly viewer: `touch=1`

`&touch=1` makes the viewer controls bigger for a touch screen (58 px toolbar buttons, 60 px menu rows, larger
text, interval selector and next/previous arrows) and removes these from the viewer: Full (fullscreen), TV Mode,
Download, "Try compatible playback", the Fit/Original toggle, Rotate and the keyboard-hint line at the bottom. Off unless `touch=1` is in the URL, so laptops and phones keep the normal controls.

## Video as the first item after boot

Chromium will not start a video with sound until someone has touched or clicked the page, so a frame that boots straight
into a video used to show a "playback blocked" error. The viewer now retries muted automatically. Videos after a first
tap play with sound again. To have sound from the very first video, start Chromium with
`--autoplay-policy=no-user-gesture-required` (in `~/.config/labwc/autostart`).

## Shuffle is a deck

Upstream's shuffle only avoided the last 100 photos shown, and for a library of 100 or fewer it became plain random
picking after the first pass, so some photos came round far more often than others. Now every photo is shown once, in
random order, before any photo is shown a second time; then a new round starts. The last few photos of one round are
kept out of the first few picks of the next so nothing repeats back-to-back at the join. Photos added by auto-refresh
join the current round. A page reload starts a new round. `newest=<N>` rounds work as before.

## Deleted files

When a photo or video fails to load, the viewer now asks the server whether the file still exists. If the answer is
404 or 410 the file is removed from the list at once, the slideshow moves straight on, and the folder is rescanned. The
file is not shown (or retried) on later rounds. The last remaining file is never removed, so an empty library still shows
the error screen. Without this, a deleted file stayed in the list until the next automatic rescan.
