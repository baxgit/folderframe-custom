# Custom branch

Branch `custom` = upstream FolderFrame v0.10.1 plus local changes to `app.js` and `styles.css`:

- hides the `.mov` clip of iPhone Live Photos when a still with the same name exists
- `?blur=soft` (or `1`) or `?blur=kiosk` blurred backdrop for photos that do not fill the screen; `?bluramount=<px>` sets the blur strength
- `?fade=1500` true crossfade between photos (milliseconds)
- the "Loading image…" note only appears if a load takes over 2.5s, never in TV mode
- `?clock=br` (or `tr`, `tl`, `bl`) small clock over the photo; `&clockfmt=12` for 12-hour time
- HEIC photos shown from the server-made WebP copy (needs `FOLDERFRAME_THUMBNAIL_SIZE=2048`) instead of decoding in the browser

`custom/Dockerfile` lays these two files over the stock `thegrog/folderframe` image (pinned by digest);
`.github/workflows/custom-image.yml` builds it and publishes `ghcr.io/<owner>/folderframe-custom`.
`custom/compose.yaml` is the Synology Container Manager project that pulls it.
