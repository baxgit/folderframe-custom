# Custom FolderFrame image: the stock published image with our patched viewer files laid over it.
# Only app.js, styles.css, about.js, index.html (no Google Fonts request), build-info.json (stamped by the workflow so About shows which build is
# running) and one added data file (vendor/places.json, the offline place-name list used by
# ?caption=location) differ from upstream; everything else (Caddy, thumbnail worker, HEIC conversion) is the
# unmodified upstream image, pinned by digest so builds are reproducible.
#
# To move to a newer upstream release: merge upstream into this branch, then change UPSTREAM_IMAGE
# to that release's digest (docker buildx imagetools inspect thegrog/folderframe:<tag>).
ARG UPSTREAM_IMAGE=thegrog/folderframe@sha256:fbff6dfd2c3ee94d2754a001549ef84db4f0905311dfefb9927d028945711c55
FROM ${UPSTREAM_IMAGE}
ARG CUSTOM_REVISION=""
LABEL io.folderframe.custom-revision="$CUSTOM_REVISION"
COPY app.js styles.css about.js index.html build-info.json /srv/app/
COPY vendor/places.json /srv/app/vendor/places.json
