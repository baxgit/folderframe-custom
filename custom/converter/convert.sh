#!/bin/bash
# FolderFrame video converter.
#
# Watches the photo folder and, for each video a Raspberry Pi browser cannot play well (HEVC from iPhones, or
# anything larger than 1080p), writes a small H.264 copy beside it named  <original name>.frame.mp4.
# The original is never touched. The custom FolderFrame build hides the original once the copy exists.
#
# Runs in the linuxserver/ffmpeg image. Settings come from environment variables (see compose.yaml).

SRC="${SRC:-/media/Library}"          # photo folder, mounted read-write
STATE="${STATE:-/state}"              # remembers files that failed, so they are not retried forever
INTERVAL="${INTERVAL:-300}"           # seconds between scans
MIN_AGE="${MIN_AGE:-120}"             # ignore files changed in the last N seconds (still uploading)
MAXW="${MAXW:-1280}"; MAXH="${MAXH:-800}"   # fit inside the frame's screen
CRF="${CRF:-24}"                      # H.264 quality: lower is better and bigger (23-28 is sensible)
PRESET="${PRESET:-veryfast}"
THREADS="${THREADS:-1}"               # CPU threads ffmpeg may use. 1 leaves the NAS's other core free (Synology cannot cap CPU in compose)
LIVE_MAX="${LIVE_MAX:-4}"             # a .mov shorter than this many seconds with a still beside it is a Live Photo clip
ONCE="${ONCE:-0}"                     # 1 = one scan then exit (testing)

mkdir -p "$STATE/failed" "$STATE/orphans"
log() { echo "$(date '+%F %T') $*"; }

needs_conversion() {   # prints a reason if $1 should be converted, nothing if it plays natively
    local f="$1" info codec width pix dur
    info=$(ffprobe -v error -select_streams v:0 -show_entries stream=codec_name,width,pix_fmt:format=duration \
           -of default=nw=1 "$f" 2>/dev/null) || return 0
    codec=$(sed -n 's/^codec_name=//p' <<<"$info"); width=$(sed -n 's/^width=//p' <<<"$info")
    pix=$(sed -n 's/^pix_fmt=//p' <<<"$info");       dur=$(sed -n 's/^duration=//p' <<<"$info")
    [ -z "$codec" ] && return 0                       # no video stream readable: nothing to do
    # iPhone Live Photo clips: short .mov with a still image of the same name beside it
    if [[ "${f,,}" == *.mov ]] && awk "BEGIN{exit !(${dur:-0} < $LIVE_MAX)}"; then
        local base="${f%.*}" ext
        for ext in heic HEIC heif HEIF jpg JPG jpeg JPEG; do [ -e "$base.$ext" ] && { echo ""; return 0; }; done
    fi
    if [ "$codec" = "h264" ] && [ "$pix" = "yuv420p" ] && [ "${width:-0}" -le 1920 ]; then echo native; return 0; fi
    echo "$codec ${width}px $pix"
}

convert_one() {
    local f="$1" out="$2" tmp="${2%/*}/.${2##*/}.part" hdr
    hdr=$(ffprobe -v error -select_streams v:0 -show_entries stream=color_transfer -of default=nw=1:nk=1 "$f" 2>/dev/null)
    local scale="scale='min($MAXW,iw)':'min($MAXH,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
    local vf_plain="$scale,format=yuv420p"
    local vf_hdr="zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,$scale,format=yuv420p"
    local vf="$vf_plain"
    [[ "$hdr" == "arib-std-b67" || "$hdr" == "smpte2084" ]] && vf="$vf_hdr"   # iPhone HDR: tone-map so colours are not washed out
    run() { nice -n 19 ffmpeg -nostdin -loglevel error -y -threads "$THREADS" -i "$f" -filter_threads "$THREADS" -map 0:v:0 -map '0:a:0?' -vf "$1" \
            -threads "$THREADS" -c:v libx264 -preset "$PRESET" -crf "$CRF" -pix_fmt yuv420p -c:a aac -b:a 128k -movflags +faststart -f mp4 "$tmp"; }
    if run "$vf" || { [ "$vf" != "$vf_plain" ] && run "$vf_plain"; }; then
        touch -r "$f" "$tmp"                     # keep the original's date so date sorting and newest= still work
        mv -f "$tmp" "$out"
        return 0
    fi
    rm -f "$tmp"; return 1
}

scan() {
    local f out key now
    while IFS= read -r -d '' f; do
        out="${f%.*}.frame.mp4"
        [ -e "$out" ] && continue
        now=$(date +%s)
        [ $(( now - $(stat -c %Y "$f") )) -lt "$MIN_AGE" ] && continue
        key=$(printf '%s|%s' "$f" "$(stat -c '%s-%Y' "$f")" | md5sum | cut -d' ' -f1)
        [ -e "$STATE/failed/$key" ] && continue
        reason=$(needs_conversion "$f")
        [ -z "$reason" ] && continue
        if [ "$reason" = native ]; then
            # Already plays on the Pi: give it a .frame.mp4 name with no re-encode and no extra disk space (hard link,
            # or a plain copy if the link is refused). The frame (convertedonly=1) shows only .frame.mp4 files.
            ln "$f" "$out" 2>/dev/null || { cp -p "$f" "${out%/*}/.${out##*/}.part" && mv -f "${out%/*}/.${out##*/}.part" "$out"; }
            [ -e "$out" ] && log "ready:      $out (already H.264, linked)"
            continue
        fi
        log "converting: $f ($reason)"
        if convert_one "$f" "$out"; then
            log "done:       $out ($(du -h "$out" | cut -f1))"
        else
            log "FAILED:     $f (will not retry unless the file changes)"; : > "$STATE/failed/$key"
        fi
    done < <(find "$SRC" -type f \( -iname '*.mov' -o -iname '*.mp4' -o -iname '*.m4v' -o -iname '*.mkv' -o -iname '*.avi' \
             -o -iname '*.3gp' -o -iname '*.mpg' -o -iname '*.mpeg' -o -iname '*.wmv' \) \
             ! -iname '*.frame.mp4' ! -name '.*' ! -path '*/@eaDir/*' ! -path '*/#recycle/*' ! -path '*/.@__thumb/*' -print0)
}

# Remove a converted copy once its original has been deleted from the library. A copy is only removed when it has
# been an orphan on two scans in a row, so a moved folder or a flaky mount cannot cost you a copy.
cleanup_orphans() {
    local c stem ext found key
    while IFS= read -r -d '' c; do
        stem="${c%.frame.mp4}"; found=0
        for ext in mov MOV Mov mp4 MP4 Mp4 m4v M4V mkv MKV avi AVI 3gp 3GP mpg MPG mpeg MPEG wmv WMV; do
            [ -e "$stem.$ext" ] && { found=1; break; }
        done
        key=$(printf '%s' "$c" | md5sum | cut -d' ' -f1)
        if [ "$found" = 1 ]; then rm -f "$STATE/orphans/$key"; continue; fi
        if [ -e "$STATE/orphans/$key" ]; then
            rm -f "$c" "$STATE/orphans/$key" && log "removed:    $c (its original video is gone)"
        else
            : > "$STATE/orphans/$key"      # first sighting: remove on the next scan if still orphaned
        fi
    done < <(find "$SRC" -type f -iname '*.frame.mp4' ! -path '*/@eaDir/*' ! -path '*/#recycle/*' -print0)
}

log "converter started: watching $SRC every ${INTERVAL}s (fit ${MAXW}x${MAXH}, crf $CRF, preset $PRESET)"
while true; do
    scan
    cleanup_orphans
    [ "$ONCE" = "1" ] && break
    sleep "$INTERVAL"
done
