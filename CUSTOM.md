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
| `blur=soft` (or `blur=1`) | Fills the empty sides of photos that don't fill the screen (portrait photos on a landscape screen) with a **heavily blurred, darkened** copy of the photo: a calm wash of colour. |
| `blur=kiosk` | The same idea with a **lighter, sharper** blur, so the sides keep recognisable shapes from the photo. Closer to the look of Immich Kiosk. |
| `bluramount=<0-100>` | Blur strength in pixels, for either mode. Defaults: 28 for `soft`, 10 for `kiosk`. |
| `fade=<milliseconds>` | A **true crossfade** between photos, for example `fade=1500`. Upstream clears the old photo before the next one appears, which shows a black gap. With this option the old photo fades out while the new one fades in. Maximum 10000. Ignored if the system's "reduce motion" setting is on. |
| `clock=br` | A small **clock** over the photo, in the bottom right. Also `tr`, `tl`, `bl`; `clock=1` means bottom right. |
| `clockfmt=12` | Use 12-hour time ("9:30 pm") instead of the default 24-hour ("21:30"). |

The clock shows the time of the device running the browser (the Pi), so set that device's time zone correctly.
It is not clickable and updates once a minute.

Example for a photo frame:

```
http://<nas-ip>:8088/?album=Library&tv=1&interval=10&remember=0&blur=kiosk&fade=1500&clock=br
```

(`album`, `tv`, `interval` and `remember` are upstream options; see upstream `CONFIGURATION.md`.)

### Always on (no option needed)

- **Live Photos.** An iPhone Live Photo is stored as a still (`IMG_1234.HEIC`) plus a short clip
  (`IMG_1234.MOV`). Upstream lists both as separate items, so each Live Photo appears twice. This build hides the
  `.mov` when a still image with the same name is in the same folder. Stand-alone videos are not affected.
- **Fast HEIC display.** Chrome on Linux cannot display HEIC, so upstream downloads the original, loads a 3 MB
  decoder and converts it in the browser, which shows "Preparing HEIC image..." for several seconds on the first
  photo. This build shows the server-made **WebP copy** instead when it is large enough for the screen, and falls
  back to the upstream route if the copy is missing or too small. On 12-megapixel test photos in desktop Chrome
  the first display dropped from about 1.7 s to 0.2 s and later photos from about 0.7 s to 0.01 s. It needs
  `FOLDERFRAME_THUMBNAIL_SIZE` set to about `2048` (see below).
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
(`thegrog/folderframe`, pinned by digest so it can't change unexpectedly) and copies our `app.js` and
`styles.css` over the originals.

`.github/workflows/custom-image.yml` runs on every push to the `custom` branch (or by hand from the Actions tab):

1. checks the syntax of `app.js` and runs the test suites;
2. builds the image for `linux/amd64` (the NAS; the Pi only opens the web page);
3. publishes it to GitHub Container Registry as `ghcr.io/<owner>/folderframe-custom`, tagged `latest` and with the
   short commit ID (use that tag to roll back).

The package must be set to **Public** (GitHub profile, Packages, Package settings) so the NAS can pull it without
logging in. It contains no photos or secrets.

To update the NAS after a new build: in Container Manager stop the project, choose Build/Pull, then start it.

## Merging a newer upstream release

1. On `main`, pull in the new upstream release; then merge `main` into `custom`.
2. Find our changes with `grep -n "Local patch" app.js` (and in `styles.css`). A header comment at the top of
   `app.js` lists them all. Resolve any conflicts; our additions are self-contained blocks, apart from small edits in
   `scanDirectory`, `setMediaLoading` and `loadMedia`/`showMedia`.
3. In `custom/Dockerfile`, change `UPSTREAM_IMAGE` to the digest of the new upstream image
   (`docker buildx imagetools inspect thegrog/folderframe:<tag>`), choosing the linux/amd64 entry.
4. Run the tests (below) and push. The workflow builds the new image.

## Where the changes are

| File | Change |
|---|---|
| `app.js` | All feature code, each block marked "Local patch": `parseBlurSettings`, `setupBlurBackdrop`, `parseFadeMs`, `setupCrossfade`, `parseClockSettings`, `setupClock`, `heicDisplaySource`, the Live Photo filter in `scanDirectory`, the replacement `setMediaLoading`, and the `startNativeLoad` wrapper in the image loader. |
| `styles.css` | Default styling for the blur backdrop and the crossfade snapshot. The clock is styled inline from `app.js`. |
| `tests/configuration.test.cjs` | New tests for every change above. One existing test was adjusted because the HEIC load now begins after a short asynchronous check when thumbnails are configured. |
| `custom/Dockerfile`, `custom/compose.yaml`, `.github/workflows/custom-image.yml` | Image recipe, NAS project and build workflow. |
| `CUSTOM.md` | This page. |

Run the tests with:

```
node --test tests/configuration.test.cjs tests/resilience.test.cjs tests/about.test.cjs
```

## Known limits

- Tested in desktop Chrome and with the project's test suite. Behaviour on a Raspberry Pi has not been measured;
  if `blur=kiosk` or the crossfade stutters there, `blur=soft` is lighter and `fade` can be left off.
- The Live Photo filter only pairs a `.mov` with a still of the same name in the same folder; it does not look at
  file contents or timestamps.
- The blur and crossfade work from the photo the viewer has already decoded. Videos show without a backdrop.
- The upstream base image is pinned, so upstream fixes (including security fixes) only arrive when the pin is updated.

## Licence

MIT, the same as upstream. Copyright of the original project remains with The-Grog; see `LICENSE` and
`THIRD_PARTY_NOTICES.md`.
