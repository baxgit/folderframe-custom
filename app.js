// FolderFrame
// Features: directory-backed albums, HEIC/HEIF handling, shuffle slideshow,
// auto-rescan, TV/photo-frame mode, local preferences, and recursive folder browsing.
//
// ---------------------------------------------------------------------------------------------
// LOCAL PATCHES - baxgit/folderframe-custom
// This is upstream FolderFrame v0.10.1 plus the additions listed here. Every change is marked
// "Local patch" so they are easy to find and re-apply when merging a newer upstream release:
//     grep -n "Local patch" app.js
// Options are URL parameters:
//     blur=soft|kiosk   bluramount=<px>   fade=<ms>   clock=br|bl|tr|tl   clockfmt=12
//     newest=<N>   pair=1   caption=location   captionpos=bl|br|tl|tr
// Always on (no option):
//     - hide the .mov clip of an iPhone Live Photo when a still with the same name exists, and skip video
//       clips saved under an image name (IMG_1234.HEIC that is really QuickTime), found by their contents
//     - show HEIC photos from the server-made WebP copy (needs FOLDERFRAME_THUMBNAIL_SIZE ~2048)
//     - show the "Loading image..." note only after a delay, and never in TV mode
// See CUSTOM.md for what each one does and how the image is built.
// ---------------------------------------------------------------------------------------------

const settingsApi = window.FolderFrameSettings;
const resilience = window.FolderFrameResilience;
let scanSession = null, gridSession = null, viewerSession = null;
let failedNavigation = null;
let warningReturnFolder = null;
let missingFolderRecovery = null;
let emptyFolderNotice = false;
const DIRECTORY_TIMEOUT = 15000, MEDIA_TIMEOUT = 30000;
const GRID_BATCH_SIZE = 100, GRID_WINDOW_SIZE = 300;
const SCAN_SIBLING_CONCURRENCY = 5; // Bounds simultaneous directory-listing requests during recursive "All Pics" scans.
const IGNORE_SENTINELS = new Set(['folderframe.ignore', '.frameignore']);
const IGNORED_DIRECTORY_NAMES = new Set([
    '@eadir', '#recycle', '@recycle', '$recycle.bin', '.trash', '.trashes',
    '.appledouble', '__macosx', '.spotlight-v100', '.fseventsd', '.snapshot',
    '.snapshots', 'system volume information', 'lost+found'
]);
function isIgnoredDirectoryName(name) {
    const normalized = String(name || '').toLowerCase();
    return IGNORED_DIRECTORY_NAMES.has(normalized) || normalized.startsWith('.trash-');
}
function isIgnoredFileName(name) {
    const normalized = String(name || '').toLowerCase();
    return normalized.startsWith('.') || normalized.startsWith('~$') ||
        ['.tmp', '.part', '.partial', '.crdownload', '.download', '.bak', '.old']
            .some(suffix => normalized.endsWith(suffix));
}
const NATIVE_VIEWER_IMAGE_CONCURRENCY = 2;
const NATIVE_THUMBNAIL_IMAGE_CONCURRENCY = 12;
const NATIVE_IMAGE_PRIORITY = Object.freeze({ grid: 0, album: 5, viewer: 10 });
const nativeViewerImageQueue = resilience.createTaskQueue({ concurrency: NATIVE_VIEWER_IMAGE_CONCURRENCY });
const nativeThumbnailImageQueue = resilience.createTaskQueue({ concurrency: NATIVE_THUMBNAIL_IMAGE_CONCURRENCY });
const videoThumbnailQueue = resilience.createTaskQueue({ concurrency: 2 });
const VIDEO_THUMBNAIL_TIMEOUT = 8000;
let gridVirtualizer = null;
function clearMediaSource(element) {
    if (element.removeAttribute) element.removeAttribute('src');
    else element.src = '';
    element.load?.();
}

function stopViewerSession() {
    if (!viewerSession) return;
    viewerSession.controller.abort();
    clearTimeout(viewerSession.timer);
    viewerSession = null;
    // Cancel the browser request too, including a streamed server transcode.
    video.pause();
    video.onended = video.onerror = video.onpause = video.onloadedmetadata = null;
    clearMediaSource(video);
    btnCompatiblePlayback.hidden = true;
}
function stopGridSession() {
    stopAlbumPreviews();
    if (!gridSession) return;
    gridSession.controller.abort();
    gridSession.observer?.disconnect();
    gridSession.cleanups.forEach(cleanup => cleanup());
    gridSession = null;
    gridVirtualizer = null;
}
function startGridSession() {
    stopGridSession();
    gridSession = { controller: new AbortController(), cleanups: new Set(), observer: null,
        folder: currentFolder, mode: galleryViewMode, appendTiles: null };
    return gridSession;
}

let galleryConfig;
let activeSource;
let preferenceKey;
let rememberPreferences = true;
let controlsEnabled = true;
let showDownloadButton = true;
let showCopyButton = true;
let showExifPanel = true;
let showGps = true;
let videoTranscodeFallback = 'auto';
let videoCapabilitiesPromise = null;
const WORKER_STATUS_POLL_MS = 15000;
const WORKER_STATUS_MAX_BACKOFF_MS = 120000;
const WORKER_STATUS_STALE_MS = 10 * 60 * 1000;
let workerStatusController = null;
let workerStatusTimer = null;
let workerStatusGeneration = 0;
let workerStatusRequestActive = false;
let workerStatusFailures = 0;
let workerStatusBaselineEstablished = false;
let workerStatusLastCompletionTime = null;
let workerStatusAcknowledgedCompletion = null;
let workerStatusPendingCompletion = null;
let workerStatusLastPayload = null;
let workerStatusLastAnnouncement = '';
let manualRefreshRequest = null;
let manualRefreshApplying = false;

function videoCapabilities() {
    if (!videoCapabilitiesPromise) videoCapabilitiesPromise = resilience.request(
        new URL('/folderframe-api/capabilities', location.href).href,
        { timeout: 3000, body: 'json' }
    ).then(value => value?.videoTranscode === true ? value : null).catch(() => null);
    return videoCapabilitiesPromise;
}

async function compatibleVideoSource(filepath, signal) {
    if (videoTranscodeFallback === 'off') return null;
    const source = new URL(filepath, location.href);
    if (source.origin !== new URL(location.href).origin || source.search || source.hash) return null;
    const capability = await videoCapabilities();
    if (signal.aborted || !capability || capability.mediaPath !== '/photos/' ||
        !source.pathname.startsWith(capability.mediaPath)) return null;
    return source;
}

async function videoFallbackUrl(filepath, signal) {
    const source = await compatibleVideoSource(filepath, signal);
    if (!source || signal.aborted) return null;
    // Error 4 can also mean a 403/404 or an unreachable source. Confirm HTTP
    // availability before asking the optional server to spend CPU on decoding.
    try {
        await resilience.request(source.href, { signal, method: 'HEAD', timeout: 8000, body: 'text' });
    } catch { return null; }
    if (signal.aborted) return null;
    const url = new URL('/folderframe-api/transcode', location.href);
    url.searchParams.set('path', decodeURIComponent(source.pathname.slice('/photos/'.length)));
    return url.href;
}
let swipeStart = null;
let gridReturn = null;
let albumPreviewSession = null;

function stopAlbumPreviews() {
    if (!albumPreviewSession) return;
    albumPreviewSession.controller.abort();
    albumPreviewSession.items?.forEach((controller, item) => { controller.abort(); item.coverImage && (item.coverImage.src = ''); });
    albumPreviewSession.observer?.disconnect();
    albumPreviewSession.queue.length = 0;
    albumPreviewSession = null;
}

function startAlbumPreviews() {
    stopAlbumPreviews();
    const session = { controller: new AbortController(), observer: null, queue: [], active: 0, items: new Map(), listingCache: new Map() };
    albumPreviewSession = session;
    const pump = () => {
        if (session.controller.signal.aborted) return;
        while (session.active < 3 && session.queue.length) {
            const { item, folder, controller } = session.queue.shift();
            if (controller.signal.aborted) continue;
            session.active++;
            loadAlbumPreview(item, folder, controller.signal)
                .finally(() => { session.active--; pump(); });
        }
    };
    const enqueue = item => {
        if (session.items.has(item)) return;
        const controller = new AbortController();
        session.items.set(item, controller);
        session.queue.push({ item, folder: item.dataset.albumFolder, controller }); pump();
    };
    if ('IntersectionObserver' in window) {
        session.observer = new IntersectionObserver(entries => {
            for (const entry of entries) {
                if (entry.isIntersecting) enqueue(entry.target);
                else {
                    session.items.get(entry.target)?.abort(); session.items.delete(entry.target);
                    if (entry.target.coverImage) entry.target.coverImage.src = '';
                    entry.target.classList.remove('has-album-cover');
                }
            }
        }, { root: gridViewContainer, rootMargin: '300px' });
    }
    return item => session.observer ? session.observer.observe(item) : enqueue(item);
}

function queueNativeImageSource(element, source, signal, { priority = 0, onStart = null } = {}) {
    const queue = priority === NATIVE_IMAGE_PRIORITY.viewer ? nativeViewerImageQueue : nativeThumbnailImageQueue;
    const operation = queue.schedule(() => new Promise((resolve, reject) => {
        if (signal?.aborted) { reject(resilience.abortError()); return; }
        const token = Symbol('native-image-load');
        const originalLoad = element.onload;
        const originalError = element.onerror;
        let settled = false;
        element.folderFrameDecodeToken = token;
        const restore = () => {
            if (element.folderFrameDecodeToken !== token) return;
            element.folderFrameDecodeToken = null;
            element.onload = originalLoad;
            element.onerror = originalError;
        };
        const finish = (handler, event) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', cancel);
            restore();
            let result;
            try { result = handler?.call(element, event); }
            catch (error) { console.error('FolderFrame: image load callback failed.', error); }
            resolve();
            return result;
        };
        const cancel = () => {
            if (settled) return;
            settled = true;
            restore();
            reject(resilience.abortError());
        };
        element.onload = event => finish(originalLoad, event);
        element.onerror = event => finish(originalError, event);
        signal?.addEventListener('abort', cancel, { once: true });
        try {
            onStart?.();
            // Visibility is already gated by our observer/queue. Browser lazy
            // loading can otherwise occupy every slot without starting a request.
            element.loading = 'eager';
            element.src = source;
        } catch (error) {
            signal?.removeEventListener('abort', cancel);
            restore();
            reject(error);
        }
    }), { signal, priority });
    // Most DOM callers are event-driven rather than awaiting this operation.
    // Attach a handler here so cancellation never becomes an unhandled rejection.
    operation.catch(error => {
        if (error?.name !== 'AbortError') console.warn('FolderFrame: native image load queue failed.', source, error);
    });
    return operation;
}

const ALBUM_COVER_MAX_DEPTH = 4;
function queueVideoThumbnail(element, source, signal) {
    const operation = videoThumbnailQueue.schedule(() => new Promise((resolve, reject) => {
        if (signal.aborted) { reject(resilience.abortError()); return; }
        const loaded = element.onloadeddata, failed = element.onerror;
        let settled = false, timer;
        const finish = (error = false, aborted = false) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal.removeEventListener('abort', cancel);
            element.onloadeddata = loaded;
            element.onerror = failed;
            if (error || aborted) clearMediaSource(element);
            if (aborted) reject(resilience.abortError());
            else {
                element.preload = 'metadata';
                try { (error ? failed : loaded)?.call(element); }
                finally { resolve(); }
            }
        };
        const cancel = () => finish(false, true);
        element.onloadeddata = () => finish();
        element.onerror = () => finish(true);
        signal.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => finish(true), VIDEO_THUMBNAIL_TIMEOUT);
        // Metadata alone need not produce a visible frame. Limit frame requests
        // separately from images, and abort them when the tile leaves the margin.
        element.preload = 'auto';
        element.src = source;
    }), { signal });
    operation.catch(error => {
        if (error.name !== 'AbortError') console.warn('FolderFrame: video preview failed.', error);
    });
    return operation;
}

const ALBUM_COVER_MAX_LISTINGS = 12;
const ALBUM_COVER_MAX_CANDIDATES = 8;
async function findAlbumCover(folder, signal, { excluded = new Set(), listingCache = albumPreviewSession?.listingCache } = {}) {
    const queue = [{ folder, depth: 0 }];
    const visited = new Set();
    let listingsChecked = 0, sawMedia = false, searchIncomplete = false;
    // Captured once, from the album's own top-level listing (depth 0), which the
    // cover search already fetches as its very first candidate. This reuses that
    // existing request instead of issuing a new one just to count items.
    let directCount = null;
    while (queue.length && listingsChecked < ALBUM_COVER_MAX_LISTINGS) {
        if (signal.aborted) throw resilience.abortError();
        const candidate = queue.shift();
        if (visited.has(candidate.folder)) continue;
        visited.add(candidate.folder); listingsChecked++;
        let listing = listingCache?.get(candidate.folder);
        if (!listing) {
            listing = await scanDirectory(candidate.folder, { signal });
            if (signal.aborted) throw resilience.abortError();
            listingCache?.set(candidate.folder, listing);
        }
        // A sentinel on the album itself hides that album. A sentinel found
        // deeper during cover discovery excludes only that descendant; keep
        // searching sibling folders for a usable cover.
        if (listing.ignored) {
            if (candidate.depth === 0) return { file: null, confirmedEmpty: true, directCount, ignored: true };
            continue;
        }
        if (candidate.depth === 0 && directCount === null) {
            directCount = {
                files: listing.filePaths.length,
                folders: listing.folderNames.length,
                hasVideo: listing.filePaths.some(isVideoFile)
            };
        }
        // A configured thumbnail root is only a naming convention. Videos need
        // a validated, explicit manifest entry before an album may request it.
        const file = listing.filePaths.find(file => !excluded.has(file) &&
            (isImageFile(file) || (isVideoFile(file) && persistentThumbnailUrls.has(file))));
        if (file) return { file, confirmedEmpty: false, directCount };
        if (listing.filePaths.some(isMediaFile)) sawMedia = true;
        if (candidate.depth < ALBUM_COVER_MAX_DEPTH) {
            listing.folderNames.forEach(name => queue.push({
                folder: candidate.folder ? `${candidate.folder}/${name}` : name,
                depth: candidate.depth + 1
            }));
        } else if (listing.folderNames.length) searchIncomplete = true;
    }
    if (queue.length) searchIncomplete = true;
    return { file: null, confirmedEmpty: !sawMedia && !searchIncomplete, directCount };
}

function albumSubtitleText(counts) {
    if (!counts) return 'Open album';
    if (counts.files > 0) {
        const noun = counts.hasVideo ? 'item' : 'photo';
        return `${counts.files} ${noun}${counts.files === 1 ? '' : 's'}`;
    }
    if (counts.folders > 0) return `${counts.folders} album${counts.folders === 1 ? '' : 's'}`;
    return 'Open album';
}

async function loadAlbumPreview(item, folder, signal) {
    item.albumPreviewController?.abort();
    const controller = new AbortController();
    item.albumPreviewController = controller;
    let timeout, previewLoadController;
    const cancel = () => { clearTimeout(timeout); controller.abort(); };
    signal.addEventListener('abort', cancel, { once: true });
    controller.signal.addEventListener('abort', () => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
    }, { once: true });
    let preview;
    let advancing = false;
    const excluded = new Set();
    const listingCache = albumPreviewSession?.listingCache || new Map();
    const active = () => !signal.aborted && !controller.signal.aborted && item.albumPreviewController === controller;
    const finish = () => { clearTimeout(timeout); signal.removeEventListener('abort', cancel); };
    const fallback = () => {
        if (!active()) return;
        if (preview) preview.hidden = true;
        item.classList.remove('has-album-cover');
    };
    const nextCover = async () => {
        if (!active()) return;
        fallback();
        if (excluded.size >= ALBUM_COVER_MAX_CANDIDATES) { finish(); return; }
        const result = await findAlbumCover(folder, controller.signal, { excluded, listingCache });
        if (!active()) return;
        if (!result.file && result.confirmedEmpty) {
            item.hidden = true;
            item.dataset.emptyAlbum = 'true';
            if (result.ignored) item.dataset.ignoredAlbum = 'true';
            finish();
            return;
        }
        if (result.directCount && !signal.aborted) {
            item.dataset.directFiles = String(result.directCount.files);
            item.dataset.directFolders = String(result.directCount.folders);
            const subtitleEl = item.querySelector('.album-subtitle');
            if (subtitleEl) subtitleEl.textContent = albumSubtitleText(result.directCount);
        }
        const file = result.file;
        if (!file) { finish(); return; }
        excluded.add(file);
        const generatedUrl = isVideoFile(file) ? persistentThumbnailUrls.get(file) : persistentThumbnailUrl(file);
        if ((isHeicFile(file) || isVideoFile(file)) && !generatedUrl) {
            await nextCover();
            return;
        }
        preview = item.coverImage || document.createElement('img');
        item.coverImage = preview;
        preview.className = 'album-cover';
        preview.alt = '';
        preview.draggable = false;
        preview.hidden = true;
        preview.decoding = 'async';
        let originalTried = false;
        const loadPreview = source => {
            previewLoadController?.abort();
            const owner = new AbortController();
            previewLoadController = owner;
            const cancelLoad = () => owner.abort();
            controller.signal.addEventListener('abort', cancelLoad, { once: true });
            const operation = queueNativeImageSource(preview, source, owner.signal, {
                priority: NATIVE_IMAGE_PRIORITY.album,
                onStart: () => {
                    clearTimeout(timeout);
                    timeout = setTimeout(() => {
                        if (!active() || previewLoadController !== owner) return;
                        clearMediaSource(preview);
                        preview.onerror?.();
                        owner.abort();
                    }, MEDIA_TIMEOUT);
                }
            });
            operation.then(
                () => controller.signal.removeEventListener('abort', cancelLoad),
                () => controller.signal.removeEventListener('abort', cancelLoad)
            );
            return operation;
        };
        preview.onload = () => {
            if (!active()) return;
            finish();
            preview.hidden = false;
            item.classList.add('has-album-cover');
        };
        preview.onerror = () => {
            if (!active() || advancing) return;
            clearTimeout(timeout);
            if (generatedUrl && !isHeicFile(file) && !isVideoFile(file) && !originalTried) {
                originalTried = true;
                loadPreview(file);
                return;
            }
            fallback();
            advancing = true;
            void nextCover().catch(() => { fallback(); finish(); })
                .finally(() => { advancing = false; });
        };
        if (!preview.parentNode) item.appendChild(preview);
        loadPreview(generatedUrl || file);
    };
    try {
        if (signal.aborted) { cancel(); finish(); return; }
        await nextCover();
    } catch (error) {
        // An unavailable preview never prevents opening the album.
        fallback();
        finish();
    }
}
let refreshInterval = 60; // Seconds; resolved per index/embed profile.

let mediaFiles = [];
let subfolders = [];
let currentFolder = '';
let currentIndex = 0;
let zoom = 1.0, panX = 0, panY = 0, imageRotation = 0;
let isDragging = false, startX = 0, startY = 0, startPanX = 0, startPanY = 0;
let isPinching = false, initialDist = 0, initialZoom = 1.0, initialMidX = 0, initialMidY = 0, initialPanX = 0, initialPanY = 0;
let slideshowPlaying = false, slideshowTimer = null, slideshowInterval = 5, slideProgress = 0;
let slideshowAnimationFrame = null, slideshowStartedAt = 0;
let uiVisible = true, idleTimer = null, imageMode = 'fit', isGridViewActive = true;
let shuffleEnabled = false, autoRefreshEnabled = true, tvModeEnabled = false;
const SHUFFLE_HISTORY_LIMIT = 100;
let shuffleHistory = [];
let shuffleHistoryIndex = -1;
// Local patch: the photos shown so far in the current shuffle round. A photo is not picked again until every other
// photo has been shown (a shuffled deck), then a new round starts. (Upstream only avoids the last 100 photos shown.)
let shuffleRound = new Set();
let shuffleAvoid = new Set();   // the last few photos of the previous round: not picked again straight away
let galleryViewMode = 'folders'; // 'folders' or 'all'
let sortMode = 'filename';
let sortDateSource = 'mtime';
const GRID_DENSITY_PX = { compact: 130, comfortable: 180, spacious: 240 };
let gridDensity = 'comfortable';
let gridTileMinPx = GRID_DENSITY_PX.comfortable;
function applyGridDensity(density) {
    gridDensity = GRID_DENSITY_PX[density] ? density : 'comfortable';
    gridTileMinPx = GRID_DENSITY_PX[gridDensity];
    document.documentElement?.style.setProperty('--grid-tile-min', gridTileMinPx + 'px');
}
const modifiedDateCache = new Map();
const DATE_CACHE_TTL = 24 * 60 * 60 * 1000;
const DATE_CACHE_LIMIT = 2000;
let dateCacheKey = null;
let scanManifest = null, scanManifestKey = null;
const SCAN_MANIFEST_VERSION = 3; // Previous directory lists excluded the newly recognized videos.
const SCAN_MANIFEST_DIRECTORY_LIMIT = 5000;
const PERSISTENT_MANIFEST_VERSION = 1;
let persistentManifestState = null;
const persistentThumbnailUrls = new Map();
const persistentExifUrls = new Map();
const persistentVideoDurations = new Map();
let manifestFailureNotice = false;
let runtimeDiscoveryMode = 'directory';

function isManifestOnlySource() {
    return activeSource?.discoveryMode === 'manifest';
}

function usesPublishedManifest() {
    return activeSource?.discoveryMode !== 'directory' && Boolean(activeSource?.manifestUrl);
}

function isPublishedManifestActive() {
    return isManifestOnlySource() || (usesPublishedManifest() && runtimeDiscoveryMode !== 'directory');
}

function persistentManifestError(message, cause = null) {
    const error = new Error(message);
    error.name = 'PersistentManifestError';
    error.code = 'PERSISTENT_MANIFEST_INVALID';
    if (cause) error.cause = cause;
    return error;
}

function isPersistentManifestError(error) {
    return error?.name === 'PersistentManifestError' || error?.code === 'PERSISTENT_MANIFEST_INVALID';
}

function cacheBustedManifestUrl(url, token) {
    if (!token) return url;
    const requestUrl = new URL(url);
    requestUrl.searchParams.set('ff_refresh', token);
    return requestUrl.href;
}

function resetPersistentManifest({ cacheBust = false } = {}) {
    clearExifSummaryCache();
    closePhotoInfo({ resume: false });
    persistentManifestState = usesPublishedManifest()
        ? { key: activeSource.manifestUrl, promise: null, index: null, unavailable: false, error: null,
            cacheBustToken: cacheBust ? `${Date.now()}-${Math.random().toString(36).slice(2)}` : null, chunks: new Map() }
        : null;
    persistentThumbnailUrls.clear();
    persistentExifUrls.clear();
    persistentVideoDurations.clear();
    updatePhotoInfoAvailability();
}

function safeManifestPath(value, { allowEmpty = false } = {}) {
    if (typeof value !== 'string' || /[\\\x00-\x1f]/.test(value)) return null;
    const parts = value.split('/').filter(Boolean);
    if ((!allowEmpty && !parts.length) || parts.some(part => part === '.' || part === '..')) return null;
    return parts.join('/');
}

function manifestAssetUrl(relative) {
    if (!activeSource.thumbnailUrl) return null;
    const path = safeManifestPath(relative);
    if (!path) return null;
    try {
        return new URL(path.split('/').map(encodeURIComponent).join('/'), activeSource.thumbnailUrl).href;
    } catch { return null; }
}

function manifestSidecarUrl(relative) {
    if (!activeSource.manifestUrl) return null;
    const path = safeManifestPath(relative);
    if (!path) return null;
    try {
        const base = new URL('./', activeSource.manifestUrl);
        const url = new URL(path.split('/').map(encodeURIComponent).join('/'), base);
        return url.origin === base.origin && url.pathname.startsWith(base.pathname) ? url.href : null;
    } catch { return null; }
}

function persistentThumbnailUrl(file) {
    return persistentThumbnailUrls.get(file) || settingsApi.thumbnailUrl(activeSource, file);
}

function validateManifestRecord(record, expectedPath) {
    if (!record || typeof record !== 'object' || record.path !== expectedPath ||
        !Array.isArray(record.files) || !Array.isArray(record.folders)) return null;
    const folders = [];
    for (const name of record.folders) {
        if (typeof name !== 'string' || !name || /[\/\\\x00-\x1f]/.test(name) || ['.', '..'].includes(name)) return null;
        if (isIgnoredDirectoryName(name)) continue;
        folders.push(name);
    }
    const files = [];
    for (const entry of record.files) {
        const path = safeManifestPath(entry?.path);
        if (!path || parentFolder(path) !== expectedPath || !isMediaFile(path)) return null;
        if (isIgnoredFileName(path.split('/').pop()) || path.split('/').some(isIgnoredDirectoryName)) continue;
        files.push({ ...entry, path });
    }
    return { files, folders };
}

function listingFromManifest(record, expectedPath) {
    const valid = validateManifestRecord(record, expectedPath);
    if (!valid) return null;
    loadDateCache();
    const now = Date.now();
    const filePaths = valid.files.map(entry => {
        const name = entry.path.split('/').pop();
        const folder = parentFolder(entry.path);
        const file = mediaUrlFor(name, folder);
        modifiedDateCache.set(file, {
            date: Number.isFinite(entry.mtime) ? entry.mtime : null,
            captureDate: Number.isFinite(entry.captureDate) ? entry.captureDate : null,
            size: Number.isFinite(entry.size) ? entry.size : null,
            checked: now
        });
        const thumbnail = entry.thumbnailPath ? manifestAssetUrl(entry.thumbnailPath) : null;
        if (thumbnail) persistentThumbnailUrls.set(file, thumbnail);
        else persistentThumbnailUrls.delete(file);
        const exif = entry.exifPath ? manifestSidecarUrl(entry.exifPath) : null;
        if (exif) persistentExifUrls.set(file, exif);
        else persistentExifUrls.delete(file);
        if (isVideoFile(file) && typeof entry.duration === 'number' &&
            Number.isFinite(entry.duration) && entry.duration > 0) {
            persistentVideoDurations.set(file, entry.duration);
        } else persistentVideoDurations.delete(file);
        return file;
    });
    const listedFiles = new Set(filePaths);
    for (const file of persistentVideoDurations.keys()) {
        const relative = settingsApi.relativeMediaPath(activeSource, file);
        if (parentFolder(relative) === expectedPath && !listedFiles.has(file)) {
            persistentVideoDurations.delete(file);
        }
    }
    return { filePaths, folderNames: [...valid.folders] };
}

async function ensurePersistentManifest(signal) {
    if (!usesPublishedManifest()) return null;
    if (!persistentManifestState || persistentManifestState.key !== activeSource.manifestUrl) resetPersistentManifest();
    const state = persistentManifestState;
    if (state.unavailable) {
        if (isManifestOnlySource()) throw state.error || persistentManifestError('The published media index is unavailable.');
        return null;
    }
    if (state.index) return state.index;
    if (!state.promise) {
        const requestUrl = cacheBustedManifestUrl(activeSource.manifestUrl, state.cacheBustToken);
        state.promise = resilience.request(requestUrl, {
            signal, timeout: DIRECTORY_TIMEOUT, cache: 'no-store', body: 'json'
        }).then(index => {
            if (!index || index.version !== PERSISTENT_MANIFEST_VERSION ||
                !index.root || typeof index.root !== 'object' ||
                !index.chunks || typeof index.chunks !== 'object' || Array.isArray(index.chunks) ||
                !validateManifestRecord(index.root, '')) {
                throw persistentManifestError('The published media index has an unsupported or invalid root record.');
            }
            state.index = index;
            console.info(`FolderFrame: loaded persistent media index${index.generatedAt ? ` from ${index.generatedAt}` : ''}.`);
            if (Array.isArray(index.errors) && index.errors.length) {
                console.warn(`FolderFrame: persistent media index reports ${index.errors.length} unreadable paths.`);
            }
            return index;
        }).catch(error => {
            state.promise = null;
            if (signal?.aborted || error?.name === 'AbortError') throw error;
            const failure = isPersistentManifestError(error)
                ? error
                : persistentManifestError('The published media index could not be loaded.', error);
            // Remember the failure for this gallery scan so a missing index is
            // not requested again for every descendant directory.
            state.unavailable = true;
            state.error = failure;
            if (isManifestOnlySource()) {
                console.warn('FolderFrame: required published media index unavailable.', error);
                throw failure;
            }
            console.warn('FolderFrame: persistent media index unavailable; scanning directory listings directly.', error);
            return null;
        });
    }
    return state.promise;
}

async function loadPersistentChunk(topFolder, signal) {
    const index = await ensurePersistentManifest(signal);
    if (!index) return null;
    const descriptor = index.chunks[topFolder];
    if (!descriptor || typeof descriptor.file !== 'string') {
        if (isManifestOnlySource()) throw persistentManifestError(`The published media index has no chunk for “${topFolder}”.`);
        return null;
    }
    const state = persistentManifestState;
    if (state.chunks.has(topFolder)) return state.chunks.get(topFolder);
    const promise = (async () => {
        try {
            const base = new URL('.', activeSource.manifestUrl);
            const chunkUrl = new URL(descriptor.file, base);
            if (chunkUrl.origin !== base.origin || !chunkUrl.pathname.startsWith(base.pathname) ||
                chunkUrl.search || chunkUrl.hash) throw new Error('Unsafe persistent manifest chunk path');
            // Chunk ownership follows the active gallery scan, not an individual
            // album-cover observer that may scroll offscreen during the request.
            const ownerSignal = scanSession?.signal || signal;
            const requestUrl = cacheBustedManifestUrl(chunkUrl.href, state.cacheBustToken);
            const chunk = await resilience.request(requestUrl, {
                signal: ownerSignal, timeout: DIRECTORY_TIMEOUT, cache: 'no-store', body: 'json'
            });
            if (!chunk || chunk.version !== PERSISTENT_MANIFEST_VERSION || chunk.root !== topFolder ||
                !chunk.directories || typeof chunk.directories !== 'object' || Array.isArray(chunk.directories)) {
                throw new Error('Invalid persistent manifest chunk');
            }
            return chunk;
        } catch (error) {
            if (scanSession?.signal?.aborted || (!scanSession && signal?.aborted) || error?.name === 'AbortError') {
                state.chunks.delete(topFolder);
                throw error;
            }
            if (isManifestOnlySource()) {
                state.chunks.delete(topFolder);
                throw (isPersistentManifestError(error)
                    ? error
                    : persistentManifestError(`The published media index chunk for “${topFolder}” is unavailable or invalid.`, error));
            }
            // Keep the resolved null in the chunk cache for this scan so each
            // descendant falls back directly without redownloading a bad chunk.
            console.warn(`FolderFrame: media index chunk for “${topFolder}” is unavailable; scanning that subtree directly.`, error);
            return null;
        }
    })();
    state.chunks.set(topFolder, promise);
    return promise;
}

async function persistentDirectoryListing(folder, signal) {
    const normalized = safeManifestPath(folder, { allowEmpty: true });
    if (normalized === null) return null;
    const index = await ensurePersistentManifest(signal);
    if (!index) return null;
    if (!normalized) {
        const listing = listingFromManifest(index.root, '');
        if (!listing && isManifestOnlySource()) {
            throw persistentManifestError('The published media index root record is invalid.');
        }
        if (!listing) console.warn('FolderFrame: persistent media index root is invalid; scanning the source directly.');
        return listing;
    }
    const topFolder = normalized.split('/')[0];
    const chunk = await loadPersistentChunk(topFolder, signal);
    if (!chunk) return null;
    const listing = listingFromManifest(chunk.directories[normalized], normalized);
    if (!listing && isManifestOnlySource()) {
        throw persistentManifestError(`The published media index has no valid record for “${normalized}”.`);
    }
    if (!listing) console.warn(`FolderFrame: persistent media index has no valid record for “${normalized}”; scanning that directory directly.`);
    return listing;
}

function getScanManifest() {
    const key = `folderframe.scan-manifest:v${SCAN_MANIFEST_VERSION}:${galleryConfig.baseUrl}:${activeSource.id}:${activeSource.url}`;
    if (scanManifestKey === key && scanManifest) return scanManifest;
    scanManifestKey = key;
    scanManifest = { version: SCAN_MANIFEST_VERSION, directories: {} };
    try {
        const stored = JSON.parse(localStorage.getItem(key) || 'null');
        if (stored?.version === SCAN_MANIFEST_VERSION && stored.directories && typeof stored.directories === 'object') {
            scanManifest = stored;
        }
    } catch (error) {
        // Invalid or unavailable browser storage falls back to normal full scans.
    }
    return scanManifest;
}

function saveScanManifest() {
    if (!activeSource.scanCache || !scanManifestKey || !scanManifest) return;
    try {
        const entries = Object.entries(scanManifest.directories)
            .sort((a, b) => (b[1].checked || 0) - (a[1].checked || 0))
            .slice(0, SCAN_MANIFEST_DIRECTORY_LIMIT);
        scanManifest.directories = Object.fromEntries(entries);
        localStorage.setItem(scanManifestKey, JSON.stringify(scanManifest));
    } catch (error) {
        // Storage quotas are optional optimization failures, never gallery failures.
    }
}

async function directoryModifiedTime(url, signal) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => controller.abort(), DIRECTORY_TIMEOUT);
    try {
        const response = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
        if (!response.ok) return null;
        const value = response.headers?.get('Last-Modified');
        const parsed = value ? Date.parse(value) : NaN;
        return Number.isFinite(parsed) ? parsed : null;
    } catch (error) {
        if (signal?.aborted) throw resilience.abortError();
        return null;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
    }
}

function trimDateCache(now = Date.now()) {
    for (const [file, entry] of modifiedDateCache) {
        if (!entry || !Number.isFinite(entry.checked) || entry.checked > now ||
            now - entry.checked >= DATE_CACHE_TTL ||
            (entry.date !== null && !Number.isFinite(entry.date)) ||
            (entry.captureDate !== null && entry.captureDate !== undefined &&
                !Number.isFinite(entry.captureDate))) modifiedDateCache.delete(file);
    }
    const oldest = [...modifiedDateCache].sort((a, b) => a[1].checked - b[1].checked);
    for (const [file] of oldest.slice(0, Math.max(0, oldest.length - DATE_CACHE_LIMIT))) modifiedDateCache.delete(file);
}

function loadDateCache() {
    const key = `folderframe.date-cache:v1:${galleryConfig.baseUrl}:${activeSource.id}:${activeSource.url}`;
    if (dateCacheKey === key) return;
    modifiedDateCache.clear();
    dateCacheKey = key;
    try {
        const entries = JSON.parse(localStorage.getItem(key) || '[]');
        if (!Array.isArray(entries)) return;
        for (const entry of entries) {
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') continue;
            const [file, value] = entry;
            // Cached metadata must never introduce URLs outside the selected source.
            if (!file.startsWith(activeSource.url) || !value || typeof value !== 'object') continue;
            modifiedDateCache.set(file, {
                date: value.date,
                captureDate: Number.isFinite(value.captureDate) ? value.captureDate : null,
                size: value.size ?? null,
                checked: value.checked
            });
        }
        trimDateCache();
    } catch (error) {
        // Private browsing, corrupt JSON, and denied storage must not stop sorting.
        modifiedDateCache.clear();
    }
}

function saveDateCache() {
    trimDateCache();
    try {
        localStorage.setItem(dateCacheKey, JSON.stringify([...modifiedDateCache]
            .filter(([file]) => file.startsWith(activeSource.url))));
    } catch (error) {
        // Keep the bounded in-memory cache if storage is full or unavailable.
    }
}
let autoRefreshTimer = null;
let autoRefreshGeneration = 0;
let isScanning = false;
let scannedFolders = 0, scannedFiles = 0;
let mediaLoadId = 0;
let mediaFailed = false;
let imageReady = false;
let reclassifiedVideoActive = false;
const EXIF_REQUEST_TIMEOUT = 8000;
const EXIF_CACHE_LIMIT = 40;
const exifSummaryCache = new Map();
let exifRequest = null;
let exifPanelFile = null;

// Cache only object URLs we create ourselves. Normal HTTP URLs are never revoked.
let specialImagePool = null;

const $ = (id) => document.getElementById(id);
const viewport = $('media-viewport');
const container = $('media-container');
const img = $('gallery-image');

// Local patch: blurred backdrop behind photos that do not fill the screen.
//   ?blur=soft             - small copy, heavy blur, darkened: a calm colour wash
//   ?blur=kiosk            - bigger copy, lighter blur, little darkening: the sides stay recognisable,
//                            closer to Immich Kiosk's blurred background
//   ?bluramount=<px>       - blur strength in CSS pixels (0-100) for either mode
// The photo is drawn into a small canvas (no second download, works for converted HEIC) that CSS
// scales up and blurs behind the normal image. It is hidden for videos and while loading.
const BLUR_PRESETS = {
    soft: { edge: 96, amount: 28, dim: 0.55, zoom: 1.25 },
    kiosk: { edge: 640, amount: 10, dim: 0.85, zoom: 1.05 }
};
function parseBlurSettings(search) {
    const params = new URLSearchParams(search);
    const raw = String(params.get('blur') ?? '').toLowerCase();
    const mode = raw === 'soft' ? 'soft' : raw === 'kiosk' ? 'kiosk' : ''; // (blur=1 was removed: one way to ask for each look)
    if (!mode) return null;
    const settings = { mode, ...BLUR_PRESETS[mode] };
    const amount = params.get('bluramount');
    if (amount !== null && /^\d{1,3}$/.test(amount)) settings.amount = Math.min(Number(amount), 100);
    // enlarge enough that the soft edge of the blur is never visible at the screen border
    settings.zoom = Math.max(settings.zoom, 1 + settings.amount / 200);
    return settings;
}
function setupBlurBackdrop(image, mediaContainer, enabled, doc = document,
    Observer = typeof MutationObserver === 'function' ? MutationObserver : null) {
    // `enabled` is a settings object from parseBlurSettings(), or plain true for the soft look.
    // Returns null (and changes nothing on the page) when blur is not requested or not supported.
    const settings = enabled && typeof enabled === 'object' ? enabled : enabled ? { mode: 'soft', ...BLUR_PRESETS.soft } : null;
    if (!settings || !Observer || !mediaContainer || !mediaContainer.parentNode) return null;
    // A canvas, not a second <img>: it reuses the photo the viewer has already decoded, so nothing is
    // downloaded twice and HEIC photos converted in the browser work too.
    const backdrop = doc.createElement('canvas');
    backdrop.id = 'blur-backdrop';
    backdrop.setAttribute('aria-hidden', 'true');
    backdrop.hidden = true;
    // Kept on the element so the crossfade snapshot (setupCrossfade) can paint the same look.
    backdrop.blurSettings = settings;
    // Inline style overrides the "soft" defaults in styles.css, so each mode sets its own blur,
    // darkness and zoom (and ?bluramount) without needing a different stylesheet.
    if (backdrop.style) {
        backdrop.style.filter = `blur(${settings.amount}px) brightness(${settings.dim})`;
        backdrop.style.transform = `scale(${settings.zoom})`;
    }
    // Inserted just before the photo container; z-index -1 (styles.css) keeps it underneath the photo.
    mediaContainer.parentNode.insertBefore(backdrop, mediaContainer);
    let painted = '';
    // Repaint whenever the displayed photo changes. The backdrop hides itself for videos, errors and
    // while no photo is shown; `painted` stops the same photo being redrawn on every style change.
    const update = () => {
        const source = image.currentSrc || image.src;
        if (image.style.display !== 'block' || !source || !image.naturalWidth || !image.naturalHeight) {
            backdrop.hidden = true; painted = ''; return;
        }
        if (source === painted && !backdrop.hidden) return;
        // Draw a reduced copy (never enlarged): the blur hides the lost detail and a small canvas is
        // cheap, which matters on a Raspberry Pi.
        const scale = Math.min(1, settings.edge / Math.max(image.naturalWidth, image.naturalHeight));
        backdrop.width = Math.max(1, Math.round(image.naturalWidth * scale));
        backdrop.height = Math.max(1, Math.round(image.naturalHeight * scale));
        // drawImage can throw for an image the canvas refuses to read; the photo then simply shows
        // without a backdrop.
        try {
            backdrop.getContext('2d').drawImage(image, 0, 0, backdrop.width, backdrop.height);
            backdrop.hidden = false; painted = source;
        } catch { backdrop.hidden = true; painted = ''; }
    };
    // The viewer swaps photos by changing the <img>'s src and display style, so watch those.
    new Observer(update).observe(image, { attributes: true, attributeFilter: ['style', 'src'] });
    return backdrop;
}
setupBlurBackdrop(img, container, parseBlurSettings(location.search));

// Local patch: crossfade between photos (enable with ?fade=<milliseconds>, e.g. ?fade=1500).
// The viewer clears the old photo before the next one loads, which left a black gap. A snapshot of
// each photo is kept; when the photo is removed the snapshot is shown in its place and fades out
// underneath while the new photo (and its blurred backdrop) fades in. Uses the Web Animations API
// so every change animates, even a cached photo that swaps within one frame.
function parseFadeMs(search) {
    const raw = new URLSearchParams(search).get('fade');
    if (raw === null || !/^\d{1,5}$/.test(raw)) return 0;
    return Math.min(Number(raw), 10000);
}
function setupCrossfade(image, viewportEl, ms, deps = {}) {
    const doc = deps.doc ?? document;
    const Observer = deps.Observer === undefined ? (typeof MutationObserver === 'function' ? MutationObserver : null) : deps.Observer;
    const reducedMotion = deps.reducedMotion ?? (() => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches);
    const backdropOf = deps.backdrop ?? (() => doc.getElementById('blur-backdrop'));
    const later = deps.setTimeout ?? ((fn, delay) => setTimeout(fn, delay));
    const cancel = deps.clearTimeout ?? (id => clearTimeout(id));
    // True while the video element is on screen (the photo is hidden because a video is playing).
    const videoShowing = deps.videoShowing ?? (() => { try { return video.style.display === 'block'; } catch { return false; } });
    // Off unless ?fade=<ms> is given and the browser supports MutationObserver and the Web Animations API.
    if (!ms || !Observer || !viewportEl || typeof image.animate !== 'function') return null;

    // The "ghost" is a canvas showing a snapshot of the previous photo. It sits at the bottom of the
    // viewport (z-index -1, see styles.css), so the new photo and its backdrop fade in above it.
    const ghost = doc.createElement('canvas');
    ghost.id = 'fade-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.hidden = true;
    viewportEl.insertBefore(ghost, viewportEl.firstChild);
    // Off-screen canvas holding the latest snapshot of the whole viewport (backdrop plus photo).
    const snap = doc.createElement('canvas');
    let lastShown = '', snapKey = '', ghostAnimation = null, ghostTimer = null, snapTimer = null;

    // Snapshot the viewport as it looks now: black, then the blurred backdrop (if any), then the photo
    // at its on-screen position. Capped at 1920px wide so it stays cheap on small hardware.
    const drawFrame = deps.drawFrame ?? (() => {
        const rect = viewportEl.getBoundingClientRect();
        const scale = Math.min(1, 1920 / Math.max(1, rect.width));
        const w = Math.max(1, Math.round(rect.width * scale)), h = Math.max(1, Math.round(rect.height * scale));
        snap.width = w; snap.height = h;
        const ctx = snap.getContext('2d');
        ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
        const backdrop = backdropOf();
        if (backdrop && !backdrop.hidden && backdrop.width) {
            // Same look as the backdrop's CSS (cover, zoom, blur, brightness), drawn at quarter size then enlarged.
            const look = backdrop.blurSettings || { amount: 28, dim: 0.55, zoom: 1.25 };
            const small = doc.createElement('canvas');
            small.width = Math.max(1, Math.round(w / 4)); small.height = Math.max(1, Math.round(h / 4));
            const sctx = small.getContext('2d');
            const cover = Math.max(small.width / backdrop.width, small.height / backdrop.height) * look.zoom;
            const bw = backdrop.width * cover, bh = backdrop.height * cover;
            if ('filter' in sctx) sctx.filter = `blur(${look.amount / 4}px) brightness(${look.dim})`; else sctx.globalAlpha = look.dim;
            sctx.drawImage(backdrop, (small.width - bw) / 2, (small.height - bh) / 2, bw, bh);
            ctx.drawImage(small, 0, 0, w, h);
        }
        const box = image.getBoundingClientRect();
        let x = (box.left - rect.left) * scale, y = (box.top - rect.top) * scale;
        let bw = box.width * scale, bh = box.height * scale;
        if (getComputedStyle(image).objectFit === 'contain') {
            const fit = Math.min(bw / image.naturalWidth, bh / image.naturalHeight);
            const dw = image.naturalWidth * fit, dh = image.naturalHeight * fit;
            x += (bw - dw) / 2; y += (bh - dh) / 2; bw = dw; bh = dh;
        }
        ctx.drawImage(image, x, y, bw, bh);
    });

    // hideGhost / showGhost remove or display the snapshot of the previous photo.
    const hideGhost = () => {
        if (ghostAnimation) { ghostAnimation.onfinish = null; ghostAnimation.cancel?.(); ghostAnimation = null; }
        cancel(ghostTimer);
        ghost.hidden = true;
    };
    const showGhost = () => {
        hideGhost();
        ghost.width = snap.width; ghost.height = snap.height;
        ghost.getContext('2d').drawImage(snap, 0, 0);
        ghost.hidden = false;
        ghostTimer = later(hideGhost, 8000); // never leave a stale frame if the next item is a video or the viewer closes
    };

    // Runs whenever the displayed photo changes. In order:
    //  1. if the old photo has just gone, put its snapshot on screen so there is no black gap;
    //  2. fade the new photo and its backdrop in over `ms`;
    //  3. fade the snapshot out, holding it fully visible for the first 60% so the swap never shows black;
    //  4. 60 ms later (once the new photo has painted) take a fresh snapshot ready for the next change.
    new Observer(() => {
        const shown = image.style.display === 'block' ? (image.currentSrc || image.src) : '';
        if (shown === lastShown) return;
        const previous = lastShown;
        lastShown = shown;
        // Respect the system "reduce motion" setting: no fading at all.
        if (reducedMotion()) { hideGhost(); return; }
        // A video is taking over: do not keep the old photo's snapshot, or it would reappear for a moment
        // between the end of the video and the next photo.
        if (!shown && videoShowing()) { hideGhost(); cancel(snapTimer); snapKey = ''; return; }
        if (previous && snapKey === previous && ghost.hidden) showGhost(); // old photo is gone: keep its frame on screen
        if (!shown) return;
        for (const target of [image, backdropOf()]) {
            if (target && !target.hidden && typeof target.animate === 'function') {
                target.animate([{ opacity: 0 }, { opacity: 1 }], { duration: ms, easing: 'ease-out' });
            }
        }
        if (!ghost.hidden) {
            ghostAnimation = ghost.animate([{ opacity: 1, offset: 0 }, { opacity: 1, offset: 0.6 }, { opacity: 0, offset: 1 }],
                { duration: ms, easing: 'linear', fill: 'forwards' });
            ghostAnimation.onfinish = hideGhost;
        }
        cancel(snapTimer);
        snapTimer = later(() => {
            if (lastShown !== shown) return;
            try { drawFrame(); snapKey = shown; } catch { snapKey = ''; }
        }, 60);
    }).observe(image, { attributes: true, attributeFilter: ['style', 'src'] });
    return ghost;
}
setupCrossfade(img, viewport, parseFadeMs(location.search));
// Local patch: small clock over the photo (enable with ?clock=br, or tr / tl / bl for another corner;
// ?clock=1 means bottom right; add &clockfmt=12 for 12-hour time, otherwise 24-hour). It shows the
// time of the device running the browser, is not clickable, and updates once a minute.
function parseClockSettings(search) {
    const params = new URLSearchParams(search);
    const corners = { '1': 'br', br: 'br', bl: 'bl', tr: 'tr', tl: 'tl' };
    const raw = String(params.get('clock') ?? '').toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(corners, raw)) return null;
    return { corner: corners[raw], hour12: params.get('clockfmt') === '12' };
}
function formatClockTime(date, hour12) {
    return date.toLocaleTimeString('en-GB', hour12
        ? { hour: 'numeric', minute: '2-digit', hour12: true }
        : { hour: '2-digit', minute: '2-digit', hour12: false });
}
function setupClock(settings, parentEl, deps = {}) {
    if (!settings || !parentEl) return null;
    const doc = deps.doc ?? document;
    const now = deps.now ?? (() => new Date());
    const later = deps.setTimeout ?? ((fn, delay) => setTimeout(fn, delay));
    const cancel = deps.clearTimeout ?? (id => clearTimeout(id));
    const el = doc.createElement('div');
    el.id = 'frame-clock';
    el.setAttribute('aria-hidden', 'true');
    // Styled inline so only app.js needs replacing. A dark translucent pill plus a text shadow keeps the
    // time readable on both light and dark photos; the font scales with the screen (vmin units).
    if (el.style) {
        const edge = '2.2vmin';
        el.style.cssText = 'position:absolute;z-index:5;pointer-events:none;user-select:none;' +
            `${settings.corner[0] === 't' ? 'top' : 'bottom'}:${edge};${settings.corner[1] === 'l' ? 'left' : 'right'}:${edge};` +
            'padding:.15em .7em;border-radius:999px;background:rgba(0,0,0,.38);color:rgba(255,255,255,.92);' +
            'font:500 clamp(16px,3vmin,42px)/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
            'font-variant-numeric:tabular-nums;letter-spacing:.02em;text-shadow:0 1px 4px rgba(0,0,0,.7);';
    }
    // Added inside #media-viewport (z-index 5) so it sits over the photo and still shows in browser fullscreen.
    parentEl.appendChild(el);
    let timer = null;
    const tick = () => {
        const date = now();
        el.textContent = formatClockTime(date, settings.hour12);
        // wake just after the next minute starts
        const wait = (60 - date.getSeconds()) * 1000 - date.getMilliseconds() + 50;
        timer = later(tick, Math.max(1000, wait));
    };
    tick();
    // Lets a caller stop the once-a-minute updates (used by tests).
    el.stopClock = () => { cancel(timer); timer = null; };
    return el;
}
setupClock(parseClockSettings(location.search), viewport);

// Local patch: newest photos first (enable with ?newest=<N>, e.g. ?newest=20).
// With shuffle on, each round of the slideshow starts with the N most recent photos, newest first, and
// then carries on with the rest in random order, so a photo someone has just added is shown soon instead of
// at some random point. "Recent" means the file's modified date (upstream's Newest sort; add &sortDate=capture
// to prefer the date the photo was taken when the server has recorded it). Without shuffle the slideshow
// already runs newest to oldest, so this option changes nothing extra. The list is sorted newest first at
// startup (see loadConfiguration), so the N newest are simply the first N entries.
function parseNewestFirstCount(search) {
    const raw = new URLSearchParams(search).get('newest');
    if (raw === null || !/^\d{1,4}$/.test(raw)) return 0;
    return Math.min(Number(raw), 1000);
}
const newestFirstCount = parseNewestFirstCount(location.search);
// The first of the newest `count` photos (the list is newest first) that has not been shown yet this round.
function pickNewestFirst(files, current, seen, count) {
    if (!count) return null;
    return files.slice(0, count).find(file => file !== current && !seen.has(file)) ?? null;
}

// Local patch: location caption (enable with ?caption=location; ?captionpos=bl|br|tl|tr picks the corner,
// default bottom left, or bottom right when the clock is already bottom left).
// The GPS position is read from the photo file itself in the browser (JPEG, HEIC/HEIF and AVIF are
// understood; other types, and photos without GPS, simply show no caption). Only the first part of the file
// is fetched, using HTTP Range requests, so this is cheap even for large originals. The position is turned
// into a place name with an offline list of about 144,000 towns and villages (vendor/places.json, GeoNames
// cities1000, CC BY 4.0), so no coordinates are ever sent to another service. The name is the nearest
// listed place within 50 km, for example "Keswick, England" or "Paris, France".
//
// --- Reading GPS from EXIF ---------------------------------------------------------------------------
// EXIF is a TIFF structure: a header, then "IFDs" (directories of 12-byte entries). IFD0 has a pointer
// (tag 0x8825) to the GPS directory, whose tags 1-4 hold latitude/longitude and their N/S, E/W references.
function gpsFromTiff(view, base) {
    try {
        const byteOrder = view.getUint16(base);
        if (byteOrder !== 0x4949 && byteOrder !== 0x4d4d) return null;
        const le = byteOrder === 0x4949;
        if (view.getUint16(base + 2, le) !== 42) return null;
        const readIfd = offset => {
            const start = base + offset;
            const count = view.getUint16(start, le);
            if (count > 512) throw new RangeError('implausible IFD');
            const entries = new Map();
            for (let i = 0; i < count; i++) {
                const at = start + 2 + i * 12;
                entries.set(view.getUint16(at, le), { type: view.getUint16(at + 2, le), count: view.getUint32(at + 4, le), at: at + 8 });
            }
            return entries;
        };
        const gpsPointer = readIfd(view.getUint32(base + 4, le)).get(0x8825);
        if (!gpsPointer) return null;
        const gps = readIfd(view.getUint32(gpsPointer.at, le));
        const reference = tag => {
            const entry = gps.get(tag);
            return entry ? String.fromCharCode(view.getUint8(entry.at)).toUpperCase() : '';
        };
        const coordinate = tag => {
            const entry = gps.get(tag);
            if (!entry || entry.type !== 5 || entry.count < 3) return null; // 5 = RATIONAL (two uint32)
            const at = base + view.getUint32(entry.at, le);
            const part = i => {
                const denominator = view.getUint32(at + i * 8 + 4, le);
                return denominator ? view.getUint32(at + i * 8, le) / denominator : NaN;
            };
            const value = part(0) + part(1) / 60 + part(2) / 3600;
            return Number.isFinite(value) ? value : null;
        };
        let latitude = coordinate(2), longitude = coordinate(4);
        if (latitude === null || longitude === null) return null;
        if (reference(1) === 'S') latitude = -latitude;
        if (reference(3) === 'W') longitude = -longitude;
        if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
        // (0, 0) is what cameras write when they have no fix; treat it as "no location".
        if (latitude === 0 && longitude === 0) return null;
        return { latitude, longitude };
    } catch { return null; }
}
// JPEG: walk the marker segments until the APP1 segment that starts with "Exif\0\0".
function gpsFromJpeg(bytes) {
    if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    let at = 2;
    while (at + 4 <= bytes.length) {
        if (bytes[at] !== 0xff) return null;
        const marker = bytes[at + 1];
        if (marker === 0xff) { at++; continue; }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; } // no length field
        if (marker === 0xd9 || marker === 0xda) return null; // end of image / start of pixel data: no EXIF
        const length = (bytes[at + 2] << 8) | bytes[at + 3];
        if (marker === 0xe1 && bytes[at + 4] === 0x45 && bytes[at + 5] === 0x78 && bytes[at + 6] === 0x69 &&
            bytes[at + 7] === 0x66 && bytes[at + 8] === 0 && bytes[at + 9] === 0) {
            const tiff = bytes.subarray(at + 10, Math.min(bytes.length, at + 2 + length));
            return gpsFromTiff(new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength), 0);
        }
        at += 2 + length;
    }
    return null;
}
// HEIC / HEIF / AVIF are "ISO base media" files: a tree of boxes (4-byte size, 4-character type). The EXIF
// block is an "item": the `iinf` box lists the items and their types, and the `iloc` box says where each
// item's bytes are in the file. Returns { offset, length } of the Exif item, { needBytes } when the `meta`
// box is longer than the bytes supplied, or null.
function heicExifLocation(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const type4 = at => String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
    const uint = (at, size) => size === 0 ? 0 : size === 4 ? view.getUint32(at) : size === 8 ? Number(view.getBigUint64(at)) :
        size === 2 ? view.getUint16(at) : size === 1 ? view.getUint8(at) : NaN;
    const boxes = (from, to) => {
        const list = [];
        let at = from;
        while (at + 8 <= to) {
            let size = view.getUint32(at), header = 8;
            const type = type4(at + 4);
            if (size === 1) { size = Number(view.getBigUint64(at + 8)); header = 16; }
            else if (size === 0) size = to - at;
            if (size < header) break;
            list.push({ type, start: at, body: at + header, end: at + size });
            at += size;
        }
        return list;
    };
    try {
        const meta = boxes(0, bytes.length).find(box => box.type === 'meta');
        if (!meta) return null;
        if (meta.end > bytes.length) return { needBytes: meta.end };
        const children = boxes(meta.body + 4, meta.end); // `meta` is a FullBox: 4 bytes of version/flags first
        const iinf = children.find(box => box.type === 'iinf');
        const iloc = children.find(box => box.type === 'iloc');
        if (!iinf || !iloc) return null;
        // iinf: which item id is the Exif item?
        const infVersion = view.getUint8(iinf.body);
        let at = iinf.body + 4 + (infVersion === 0 ? 2 : 4);
        let exifId = null;
        for (const box of boxes(at, iinf.end)) {
            if (box.type !== 'infe') continue;
            const version = view.getUint8(box.body);
            if (version < 2) continue;
            const idSize = version === 2 ? 2 : 4;
            const typeAt = box.body + 4 + idSize + 2;
            if (type4(typeAt) === 'Exif') { exifId = uint(box.body + 4, idSize); break; }
        }
        if (exifId === null) return null;
        // iloc: where are that item's bytes?
        const version = view.getUint8(iloc.body);
        const sizes = view.getUint8(iloc.body + 4), sizes2 = view.getUint8(iloc.body + 5);
        const offsetSize = sizes >> 4, lengthSize = sizes & 15, baseSize = sizes2 >> 4, indexSize = version === 1 || version === 2 ? sizes2 & 15 : 0;
        at = iloc.body + 6;
        const itemCount = version < 2 ? uint(at, 2) : uint(at, 4);
        at += version < 2 ? 2 : 4;
        for (let i = 0; i < itemCount && at < iloc.end; i++) {
            const id = version < 2 ? uint(at, 2) : uint(at, 4);
            at += version < 2 ? 2 : 4;
            let method = 0;
            if (version === 1 || version === 2) { method = view.getUint16(at) & 15; at += 2; }
            at += 2; // data_reference_index
            const base = uint(at, baseSize); at += baseSize;
            const extents = view.getUint16(at); at += 2;
            let first = null;
            for (let e = 0; e < extents; e++) {
                at += indexSize;
                const offset = uint(at, offsetSize); at += offsetSize;
                const length = uint(at, lengthSize); at += lengthSize;
                if (e === 0) first = { offset: base + offset, length };
            }
            if (id === exifId) {
                // Only whole-file offsets (method 0) and a single, sensibly sized extent are supported.
                if (method !== 0 || extents !== 1 || !first || !Number.isFinite(first.offset) ||
                    !(first.length > 8) || first.length > 1048576) return null;
                return first;
            }
        }
        return null;
    } catch { return null; }
}
// The Exif item starts with a 4-byte count of bytes to skip before the TIFF header ("Exif\0\0" etc.).
function gpsFromExifItem(payload) {
    if (!payload || payload.length < 12) return null;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    return gpsFromTiff(view, 4 + view.getUint32(0));
}
// Fetch bytes start..end of a file. A server that ignores Range and answers 200 is only usable from the
// start of the file; reading stops after the bytes wanted so a large file is never downloaded in full.
async function fetchByteRange(url, start, end, signal) {
    const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, signal, cache: 'no-store' });
    if (!(response.status === 206 || (response.status === 200 && start === 0))) throw new Error(`range request failed (${response.status})`);
    const wanted = end - start + 1;
    if (!response.body || typeof response.body.getReader !== 'function') {
        return new Uint8Array((await response.arrayBuffer()).slice(0, wanted));
    }
    const reader = response.body.getReader();
    const chunks = []; let total = 0;
    try {
        while (total < wanted) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value); total += value.length;
        }
    } finally { try { await reader.cancel(); } catch { /* already finished */ } }
    const out = new Uint8Array(Math.min(total, wanted));
    let position = 0;
    for (const chunk of chunks) {
        const piece = chunk.subarray(0, Math.max(0, out.length - position));
        out.set(piece, position); position += piece.length;
    }
    return out;
}
async function readPhotoGps(url, signal, deps = {}) {
    const fetchRange = deps.fetchRange ?? fetchByteRange;
    if (/\.jpe?g$/i.test(url)) return gpsFromJpeg(await fetchRange(url, 0, 131071, signal));
    if (!/\.(heic|heif|avif)$/i.test(url)) return null;
    let bytes = await fetchRange(url, 0, 262143, signal);
    let found = heicExifLocation(bytes);
    if (found && found.needBytes) {
        if (found.needBytes > 4 * 1024 * 1024) return null;
        bytes = await fetchRange(url, 0, found.needBytes - 1, signal);
        found = heicExifLocation(bytes);
    }
    if (!found || found.needBytes) return null;
    const end = found.offset + found.length;
    const payload = end <= bytes.length ? bytes.subarray(found.offset, end) : await fetchRange(url, found.offset, end - 1, signal);
    return gpsFromExifItem(payload);
}
//
// --- Turning a position into a place name -----------------------------------------------------------------
// vendor/places.json holds the places as base64 typed arrays (see custom/tools/build_places.py). They are
// decoded once and indexed in 1-degree cells so a lookup only looks at the 25 cells around the photo.
const PLACE_MAX_KM = 50;
function decodeBase64Array(text, Type) {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Type(bytes.buffer);
}
function buildPlaceIndex(data) {
    if (!data || data.v !== 1 || !Array.isArray(data.names)) throw new Error('unsupported places file');
    const index = {
        names: data.names, cc: data.cc, admin: data.admin, count: data.names.length,
        lat: decodeBase64Array(data.lat, Int16Array), lon: decodeBase64Array(data.lon, Int16Array),
        ci: decodeBase64Array(data.ci, Uint8Array), ai: decodeBase64Array(data.ai, Uint16Array), cells: new Map()
    };
    for (let i = 0; i < index.count; i++) {
        const key = Math.floor(index.lat[i] / 100) * 1000 + Math.floor(index.lon[i] / 100);
        const cell = index.cells.get(key);
        if (cell) cell.push(i); else index.cells.set(key, [i]);
    }
    return index;
}
// Nearest listed place within PLACE_MAX_KM, or null (open sea, remote areas).
function lookupPlace(index, latitude, longitude) {
    if (!index || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    const latCell = Math.floor(latitude), lonCell = Math.floor(longitude);
    const cosLat = Math.max(0.2, Math.cos(latitude * Math.PI / 180));
    const lonSpan = Math.min(5, Math.ceil(PLACE_MAX_KM / (111.32 * cosLat)));
    let best = -1, bestKm = Infinity;
    for (let dLat = -1; dLat <= 1; dLat++) {
        for (let dLon = -lonSpan; dLon <= lonSpan; dLon++) {
            let lon = lonCell + dLon;
            if (lon < -180) lon += 360; else if (lon >= 180) lon -= 360; // across the date line
            const cell = index.cells.get((latCell + dLat) * 1000 + lon);
            if (!cell) continue;
            for (const i of cell) {
                const dy = (index.lat[i] / 100 - latitude) * 110.57;
                let dLonDeg = Math.abs(index.lon[i] / 100 - longitude);
                if (dLonDeg > 180) dLonDeg = 360 - dLonDeg;
                const dx = dLonDeg * 111.32 * cosLat;
                const km = Math.hypot(dx, dy);
                if (km < bestKm) { bestKm = km; best = i; }
            }
        }
    }
    if (best < 0 || bestKm > PLACE_MAX_KM) return null;
    return { name: index.names[best], admin: index.admin[index.ai[best]], cc: index.cc[index.ci[best]], km: bestKm };
}
// "Keswick, England" for countries that use their regions in everyday addresses, otherwise "Paris, France".
const PLACE_REGION_COUNTRIES = new Set(['GB', 'US', 'CA', 'AU', 'NZ']);
function formatPlaceName(place) {
    if (!place) return '';
    if (PLACE_REGION_COUNTRIES.has(place.cc)) return place.admin && place.admin !== place.name ? `${place.name}, ${place.admin}` : place.name;
    let country = place.cc;
    try { country = new Intl.DisplayNames(['en-GB'], { type: 'region' }).of(place.cc) || place.cc; } catch { /* keep the code */ }
    return country && country !== place.name ? `${place.name}, ${country}` : place.name;
}
let placeIndexPromise = null;
function loadPlaceIndex(deps = {}) {
    if (!placeIndexPromise) {
        const doFetch = deps.fetch ?? (url => fetch(url, { cache: 'default' }));
        placeIndexPromise = doFetch(deps.url ?? 'vendor/places.json')
            .then(response => { if (!response.ok) throw new Error(`places file ${response.status}`); return response.json(); })
            .then(buildPlaceIndex)
            .catch(error => { placeIndexPromise = null; throw error; }); // try again on the next photo
    }
    return placeIndexPromise;
}
//
// --- The caption itself --------------------------------------------------------------------------------------
function parseCaptionSettings(search, clock = null) {
    const params = new URLSearchParams(search);
    if (String(params.get('caption') ?? '').toLowerCase() !== 'location') return null;
    const corners = ['bl', 'br', 'tl', 'tr'];
    const wanted = String(params.get('captionpos') ?? '').toLowerCase();
    const corner = corners.includes(wanted) ? wanted : (clock && clock.corner === 'bl' ? 'br' : 'bl');
    return { kind: 'location', corner };
}
async function locationCaptionFor(file, signal, deps = {}) {
    if (!isImageFile(file)) return '';
    try {
        const position = await (deps.readGps ?? readPhotoGps)(file, signal);
        if (!position) return '';
        const index = await (deps.loadIndex ?? loadPlaceIndex)();
        return formatPlaceName(lookupPlace(index, position.latitude, position.longitude));
    } catch { return ''; }
}
function setupLocationCaption(settings, parentEl, deps = {}) {
    if (!settings || !parentEl) return null;
    const doc = deps.doc ?? document;
    const resolve = deps.resolve ?? locationCaptionFor;
    const el = doc.createElement('div');
    el.id = 'frame-caption';
    el.setAttribute('aria-hidden', 'true');
    // Same look as the clock; fades in once the place is known and out when the photo changes.
    if (el.style) {
        const edge = '2.2vmin';
        el.style.cssText = 'position:absolute;z-index:5;pointer-events:none;user-select:none;display:flex;align-items:center;gap:.45em;' +
            `${settings.corner[0] === 't' ? 'top' : 'bottom'}:${edge};${settings.corner[1] === 'l' ? 'left' : 'right'}:${edge};` +
            'max-width:60vw;padding:.15em .8em .15em .6em;border-radius:999px;background:rgba(0,0,0,.38);color:rgba(255,255,255,.92);' +
            'font:500 clamp(14px,2.6vmin,38px)/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
            'letter-spacing:.02em;text-shadow:0 1px 4px rgba(0,0,0,.7);opacity:0;transition:opacity .6s ease;';
        el.style.opacity = '0';
    }
    const icon = doc.createElement('span');
    // A small map pin (fixed markup, no photo data in it); emoji would be missing on a bare Raspberry Pi.
    icon.innerHTML = '<svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" style="display:block"><path fill="currentColor" d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7zm0 9.5A2.5 2.5 0 1 1 12 6.5a2.5 2.5 0 0 1 0 5z"/></svg>';
    const text = doc.createElement('span');
    el.appendChild(icon); el.appendChild(text);
    parentEl.appendChild(el);
    const cache = new Map(), inflight = new Map();
    let token = 0;
    const hide = () => { if (el.style) el.style.opacity = '0'; };
    // One lookup per photo, shared by prepare() and show(), remembered afterwards.
    const nameFor = file => {
        if (cache.has(file)) return Promise.resolve(cache.get(file));
        if (!inflight.has(file)) {
            inflight.set(file, Promise.resolve().then(() => resolve(file)).catch(() => '').then(name => {
                inflight.delete(file);
                cache.set(file, name || '');
                if (cache.size > 200) cache.delete(cache.keys().next().value);
                return name || '';
            }));
        }
        return inflight.get(file);
    };
    const namesFor = files => Promise.all((files || []).filter(Boolean).map(nameFor));
    // Look the names up ahead of time without touching what is on screen. The viewer calls this as soon as
    // a photo starts loading, and show() once the photo is actually displayed, so the caption never
    // changes before its photo does.
    const prepare = files => namesFor(files);
    // `files` is the photo on screen (or both photos of a pair). Several places are joined with " · ".
    const show = files => {
        const mine = ++token;
        hide();
        const list = (files || []).filter(Boolean);
        if (!list.length) return Promise.resolve('');
        return namesFor(list).then(names => {
            const caption = [...new Set(names.filter(Boolean))].join(' · ');
            if (mine !== token) return caption;
            text.textContent = caption;
            if (caption && el.style) el.style.opacity = '1';
            return caption;
        });
    };
    return { el, show, hide, prepare };
}
const locationCaption = setupLocationCaption(parseCaptionSettings(location.search, parseClockSettings(location.search)), viewport);

// Local patch: two portrait photos side by side (enable with ?pair=1).
// When the photo about to be shown is portrait, a second portrait photo is found and both are drawn onto
// one canvas, which is then handed to the normal viewer as if it were a single picture. So fit/original
// size, the blurred backdrop, the crossfade and the clock all work unchanged.
//   - Orientation comes from the server-made WebP copy of each photo (small, EXIF rotation already applied;
//     see FOLDERFRAME_THUMBNAIL_SIZE). If a copy is too small for the screen the original is used instead,
//     except HEIC, which has no copy to fall back on (that photo is simply shown alone).
//   - In order (not shuffled) the partner is the next photo in the folder if it is portrait too.
//   - When shuffled, the partner is picked from the photos not shown yet (newest first when ?newest=N is on)
//     and is counted as shown, so it will not come round again straight away.
//   - Next skips over the partner, Previous returns to the whole pair. `pairRecord` remembers each choice
//     so going back and forward shows the same pairs. Videos, GIFs and landscape photos are always shown alone.
const PAIR_PORTRAIT_RATIO = 1.1;   // height / width a photo needs to count as portrait (squares stay single)
const PAIR_MAX_PROBES = 8;         // how many candidates are checked at once when shuffled
const PAIR_IMAGE_CACHE_LIMIT = 12; // decoded photos kept so the next pair is ready quickly
function parsePairSettings(search) {
    return ['1', 'true', 'on', 'yes'].includes(String(new URLSearchParams(search).get('pair') ?? '').toLowerCase());
}
const pairEnabled = parsePairSettings(location.search);
// Local patch: ?convertedonly=1 shows a video only once the NAS converter has written its playable copy
// (X.frame.mp4). A video that is still waiting to be converted, or that could not be converted, stays hidden
// instead of failing to render on the frame.
const convertedOnly = ['1', 'true', 'on', 'yes'].includes(
    String(new URLSearchParams(location.search).get('convertedonly') ?? '').toLowerCase());
function isPortraitSize(width, height) { return width > 0 && height > width * PAIR_PORTRAIT_RATIO; }
function isPairable(file) { return isImageFile(file) && !/\.gif$/i.test(file); }
const pairImageCache = new Map(); // file -> Promise<HTMLImageElement | null>
function loadPairImage(file, deps = {}) {
    if (pairImageCache.has(file)) return pairImageCache.get(file);
    const makeImage = deps.makeImage ?? (() => new Image());
    const thumbnailUrl = deps.thumbnailUrl ?? persistentThumbnailUrl;
    const wanted = deps.wantedEdge ?? Math.min(1600, Math.max(window.innerHeight || 0, 1));
    const attempt = url => new Promise(resolve => {
        const image = makeImage();
        const timer = setTimeout(() => finish(null), 10000);
        const finish = result => { clearTimeout(timer); image.onload = image.onerror = null; resolve(result); };
        image.onload = () => finish(image.naturalWidth && image.naturalHeight ? image : null);
        image.onerror = () => finish(null);
        image.src = url;
    });
    const promise = (async () => {
        const thumb = thumbnailUrl(file);
        let image = thumb ? await attempt(thumb) : null;
        // A copy smaller than the screen would look soft: use the original where the browser can decode it.
        if ((!image || Math.max(image.naturalWidth, image.naturalHeight) < wanted) && !isHeicFile(file)) {
            image = (await attempt(file)) || image;
        }
        return image;
    })();
    pairImageCache.set(file, promise);
    if (pairImageCache.size > PAIR_IMAGE_CACHE_LIMIT) pairImageCache.delete(pairImageCache.keys().next().value);
    promise.then(image => { if (!image && pairImageCache.get(file) === promise) pairImageCache.delete(file); }); // retry failures later
    return promise;
}
// Files that may be the partner of `current`, best first.
function pairCandidates(current, { files, index, shuffle, seen, newestCount = 0, sortMode: mode = '', random = Math.random }) {
    if (files.length < 2) return [];
    if (!shuffle) {
        // No wrapping: the last photo of the folder is shown alone rather than paired with the first.
        const next = files[index + 1];
        return next && next !== current && isPairable(next) ? [next] : [];
    }
    const out = [];
    const pool = files.filter(file => file !== current && !seen.has(file) && isPairable(file));
    if (mode === 'newest' && newestCount) {
        for (const file of files.slice(0, newestCount)) {
            if (out.length >= PAIR_MAX_PROBES) break;
            if (file !== current && !seen.has(file) && isPairable(file)) out.push(file);
        }
    }
    while (out.length < PAIR_MAX_PROBES && pool.length) {
        const pick = Math.floor(random() * pool.length);
        const file = pool.splice(pick, 1)[0];
        if (!out.includes(file)) out.push(file);
    }
    return out;
}
// Decide what to show for `file`: null (alone) or { partner, images: [leadImage, partnerImage] }.
// `forced` is a partner chosen earlier (replaying history); `decide` is false when no new choice may be made.
async function resolvePair(file, { forced, decide, context }, deps = {}) {
    if (!isPairable(file)) return null;
    const load = deps.loadImage ?? loadPairImage;
    const lead = await load(file);
    if (!lead || !isPortraitSize(lead.naturalWidth, lead.naturalHeight)) return null;
    const list = forced ? [forced] : decide ? (deps.candidates ?? pairCandidates)(file, context) : [];
    const images = await Promise.all(list.map(candidate => load(candidate)));
    const at = images.findIndex(image => image && isPortraitSize(image.naturalWidth, image.naturalHeight));
    return at < 0 ? null : { partner: list[at], images: [lead, images[at]] };
}
// Draw the two photos side by side, same height, a thin gap between (transparent, so a blurred backdrop
// shows through). Returns { url } for an object URL the caller must revoke, or null.
async function composePair(images, deps = {}) {
    const doc = deps.doc ?? document;
    const canvas = doc.createElement('canvas');
    const height = Math.min(2048, Math.max(...images.map(image => image.naturalHeight)));
    const widths = images.map(image => Math.max(1, Math.round(image.naturalWidth * height / image.naturalHeight)));
    const gap = Math.max(8, Math.round(height * 0.02));
    canvas.width = widths[0] + gap + widths[1];
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(images[0], 0, 0, widths[0], height);
    context.drawImage(images[1], widths[0] + gap, 0, widths[1], height);
    const toBlob = type => new Promise(resolve => canvas.toBlob(resolve, type, 0.9));
    let blob = await toBlob('image/webp');          // keeps the transparent gap, and is quick to encode
    if (!blob || blob.type !== 'image/webp') blob = await toBlob('image/png');
    canvas.width = canvas.height = 0;                 // release the pixels
    return blob ? { url: (deps.createObjectURL ?? URL.createObjectURL.bind(URL))(blob) } : null;
}
const pairRecord = new Map(); // lead file -> partner file, or null when it was shown alone
let currentPair = null;       // { lead, partner } while a pair is on screen
function rememberPair(lead, partner) {
    pairRecord.delete(lead);
    pairRecord.set(lead, partner);
    if (pairRecord.size > 400) pairRecord.delete(pairRecord.keys().next().value);
}
// Where Next goes in folder order: past the partner when a pair is showing.
function sequentialNextIndex(files, index, pair) {
    if (pair && pair.lead === files[index]) {
        const at = files.indexOf(pair.partner);
        if (at >= 0) return at + 1;
    }
    return index + 1;
}
// Where Previous goes in folder order: { index, solo }. A recorded pair ending just before is shown whole.
function sequentialPrevTarget(files, index, record) {
    const n = files.length;
    const target = ((index - 1) % n + n) % n;
    const before = ((target - 1) % n + n) % n;
    if (n > 2 && record.get(files[before]) === files[target]) return { index: before, solo: false };
    return { index: target, solo: !record.has(files[target]) };
}

const video = $('gallery-video');
const mediaTitle = $('media-title');
const mediaIndex = $('media-index');
const btnRotate = $('btn-rotate');
const btnResetZoom = $('btn-reset-zoom');
const btnImageMode = $('btn-image-mode');
const btnDownload = $('btn-download');
const btnCopyLink = $('btn-copy-link');
const btnCopyFilename = $('btn-copy-filename');
const btnViewerOptions = $('btn-viewer-options');
const viewerOptionsMenu = $('viewer-options-menu');

// Local patch: ?power=1 adds "Restart frame" and "Shut down frame" to the viewer menu. A web page cannot power off the
// computer it runs on, so the buttons call a small helper service on the Pi (custom/pi/frame-power.py) that listens
// on 127.0.0.1 only. The browser on any other device cannot reach it, so the buttons do nothing there. Each button
// needs a second tap within 5 seconds to confirm. ?powerport= changes the helper's port (default 8099).
function parseTouchUi(search) {
    return ['1', 'true', 'on', 'yes'].includes(String(new URLSearchParams(search).get('touch') ?? '').toLowerCase());
}
function parsePowerSettings(search) {
    const params = new URLSearchParams(search);
    const enabled = ['1', 'true', 'on', 'yes'].includes(String(params.get('power') ?? '').toLowerCase());
    const port = Number(params.get('powerport'));
    return { enabled, port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 8099 };
}
function setupPowerMenu(menu, beforeNode, settings, deps = {}) {
    if (!settings?.enabled || !menu) return [];
    const doc = deps.document ?? document;
    const send = deps.fetch ?? ((url, init) => fetch(url, init));
    const later = deps.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    const cancel = deps.clearTimeout ?? (id => clearTimeout(id));
    const actions = [['restart', 'Restart frame', 'reboot', 'Restarting…'], ['shutdown', 'Shut down frame', 'shutdown', 'Shutting down…']];
    return actions.map(([id, label, path, doneText]) => {
        const button = doc.createElement('button');
        button.id = `btn-power-${id}`;
        button.type = 'button';
        button.className = 'btn btn-secondary ff-btn';
        button.setAttribute('role', 'menuitem');
        const text = doc.createElement('span');
        text.className = 'button-label';
        text.textContent = label;
        button.appendChild(text);
        let armed = null;
        button.addEventListener('click', async () => {
            if (armed === null) {
                text.textContent = 'Tap again to confirm';
                armed = later(() => { armed = null; text.textContent = label; }, 5000);
                return;
            }
            cancel(armed); armed = null;
            text.textContent = 'Sending…';
            try {
                await send(`http://127.0.0.1:${settings.port}/${path}`, { method: 'POST', mode: 'no-cors' });
                text.textContent = doneText;
            } catch {
                text.textContent = 'Power helper not reachable';
                later(() => { text.textContent = label; }, 4000);
            }
        });
        menu.insertBefore(button, beforeNode ?? null);
        return button;
    });
}
setupPowerMenu(viewerOptionsMenu, $('btn-about-viewer'), parsePowerSettings(location.search));
const btnCompatiblePlayback = $('btn-compatible-playback');
const btnPhotoInfo = $('btn-photo-info');
const photoInfoDesktopSlot = $('photo-info-desktop-slot');
const photoInfoMenuSlot = $('photo-info-menu-slot');
const photoInfoPanel = $('photo-info-panel');
const photoInfoContent = $('photo-info-content');
const btnClosePhotoInfo = $('btn-close-photo-info');
const imageModeText = $('image-mode-text');
const btnPlayPause = $('btn-play-pause');
const playIcon = btnPlayPause.querySelector('.play-icon');
const pauseIcon = btnPlayPause.querySelector('.pause-icon');
const slideshowText = $('slideshow-text');
const selectInterval = $('select-interval');
const progressBar = $('progress-bar');
const progressContainer = $('progress-container');
const btnFullscreen = $('btn-fullscreen');
const navLeft = $('nav-left');
const navRight = $('nav-right');
const helpHint = $('help-hint');
const warningOverlay = $('warning-overlay');
const btnRetryWarning = $('btn-retry-warning');
const wrapper = $('gallery-wrapper');
const gridViewContainer = $('grid-view-container');
const thumbnailGrid = $('thumbnail-grid');
const btnRefreshGrid = $('btn-refresh-grid');
const btnShowGrid = $('btn-show-grid');
const gridCount = $('grid-count');
const gridPath = $('grid-path');
const breadcrumb = $('breadcrumb');
const btnShuffle = $('btn-shuffle');
const btnAutoRefresh = $('btn-auto-refresh');
const btnGridOptions = $('btn-grid-options');
const gridOptionsMenu = $('grid-options-menu');
const gridHeader = $('grid-header');
const gridHeaderMain = gridHeader?.querySelector('.grid-header-main');
const gridActions = gridHeader?.querySelector('.grid-actions');
const gridDensitySlot = $('grid-density-slot');
const gridDensityMenuSlot = $('grid-density-menu-slot');
const gridViewModeSlot = $('grid-view-mode-slot');
const gridViewModeMenuSlot = $('grid-view-mode-menu-slot');
const gridSortSlot = $('grid-sort-slot');
const gridSortMenuSlot = $('grid-sort-menu-slot');
const gridRefreshSlot = $('grid-refresh-slot');
const gridRefreshMenuSlot = $('grid-refresh-menu-slot');
const btnViewMode = $('btn-view-mode');
const btnTvMode = $('btn-tv-mode');
const scanStatus = $('scan-status');
const workerStatusButton = $('worker-status-button');
const workerStatusDetails = $('worker-status-details');
const workerStatusReload = $('worker-status-reload');
const videoErrorOverlay = $('video-error-overlay');
const videoErrorText = $('video-error-text');
const videoErrorFfmpeg = $('video-error-ffmpeg');
const btnCloseVideoError = $('btn-close-video-error');

window.addEventListener('DOMContentLoaded', async () => {
    await loadConfiguration();
    setupEventListeners();
    updateControlStates();
    updateFullscreenButton();
    const loaded = await loadGallery({ preserveView: false });
    if (loaded !== false) updateFolderHistory(currentFolder, 'replace');
    updateGalleryHeaderLayout();
    startAutoRefreshTimer();
    startWorkerStatusPolling({ reset: true });

    if (slideshowPlaying && mediaFiles.length > 0 && isGridViewActive) {
        enterFullScreenViewer(currentIndex);
    } else if (!mediaFiles.length) {
        stopSlideshow();
    }
});

window.addEventListener('popstate', async () => {
    const folder = new URL(location.href).searchParams.get('album') || '';
    if (folder !== currentFolder) await navigateToFolder(folder, { historyMode: 'none' });
});

window.addEventListener('beforeunload', () => {
    scanSession?.abort(); stopWorkerStatusPolling(); stopViewerSession(); stopGridSession(); clearImageBlobCache();
});

function isHeicFile(path) { return /\.(heic|heif)$/i.test(path); }
function isImageFile(path) { return /\.(jpe?g|png|webp|gif|avif|bmp|heic|heif)$/i.test(path); }
function isVideoFile(path) { return /\.(mp4|mov|webm|m4v|avi|wmv|asf|mpg|mpeg|mkv|3gp|3g2)$/i.test(path); }
function isMediaFile(path) { return isImageFile(path) || isVideoFile(path); }

function currentDirectoryUrl(folder = currentFolder) {
    return settingsApi.directoryUrl(activeSource, folder);
}

function mediaUrlFor(filename, folder = currentFolder) {
    return settingsApi.mediaUrl(activeSource, folder, filename);
}

function updateFolderHistory(folder, mode = 'push') {
    if (!window.history?.pushState) return;
    const url = new URL(location.href);
    if (folder) url.searchParams.set('album', folder);
    else url.searchParams.delete('album');
    const state = { ...(window.history.state || {}), folderFrameAlbum: folder };
    window.history[mode === 'replace' ? 'replaceState' : 'pushState'](state, '', url);
}

function savePreferences() {
    if (!rememberPreferences || !preferenceKey) return;
    try {
        localStorage.setItem(preferenceKey, JSON.stringify({
            album: currentFolder, interval: slideshowInterval, imageMode,
            shuffle: shuffleEnabled, autoRefresh: autoRefreshEnabled,
            view: galleryViewMode, sort: sortMode, gridDensity
        }));
    } catch (error) {
        // Storage can be unavailable in privacy modes and embedded contexts.
        console.warn('Could not save FolderFrame preferences:', error);
    }
}

async function loadConfiguration() {
    const warnings = [];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
        const response = await fetch('./folderframe.config.json', { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        galleryConfig = settingsApi.normalizeConfig(await response.json(), location.href);
    } catch (error) {
        galleryConfig = settingsApi.normalizeConfig({}, location.href);
        warnings.push(`Could not use folderframe.config.json (${error.message}). Using built-in defaults.`);
    } finally {
        clearTimeout(timeout);
    }
    const resolved = settingsApi.resolveSettings(galleryConfig, location.search, key => localStorage.getItem(key));
    const startupSettings = resolved.settings;
    activeSource = resolved.source;
    runtimeDiscoveryMode = usesPublishedManifest() ? 'pending' : 'directory';
    preferenceKey = resolved.preferenceKey;
    rememberPreferences = startupSettings.rememberPreferences;
    controlsEnabled = startupSettings.controls;
    showDownloadButton = startupSettings.showDownloadButton;
    showCopyButton = startupSettings.showCopyButton;
    showExifPanel = startupSettings.showExifPanel;
    showGps = startupSettings.showGps;
    videoTranscodeFallback = startupSettings.videoTranscodeFallback;
    btnDownload.hidden = !showDownloadButton;
    btnCopyLink.hidden = !showCopyButton || !imageClipboardAvailable();
    if (btnCopyFilename) btnCopyFilename.hidden = btnCopyLink.hidden;
    document.body.classList.toggle('hide-filenames', !startupSettings.showFilenames);
    document.body.classList.toggle('hide-viewer-button-labels', !startupSettings.showButtonLabels);
    document.body.classList.toggle('controls-free', !controlsEnabled);
    // Local patch: ?touch=1 (see the touch-ui rules at the end of styles.css).
    document.body.classList.toggle('touch-ui', parseTouchUi(location.search));
    currentFolder = startupSettings.album;
    galleryViewMode = startupSettings.view;
    sortMode = startupSettings.sort;
    sortDateSource = startupSettings.sortDateSource;
    // Local patch: ?newest=<N> needs the list sorted newest first (see pickNewestFirst).
    if (newestFirstCount) sortMode = 'newest';
    slideshowInterval = startupSettings.interval;
    imageMode = startupSettings.imageMode;
    shuffleEnabled = startupSettings.shuffle;
    autoRefreshEnabled = startupSettings.autoRefresh;
    refreshInterval = startupSettings.refreshInterval;
    tvModeEnabled = startupSettings.tvMode;
    slideshowPlaying = startupSettings.autoplay;
    applyGridDensity(startupSettings.gridDensity);

    const selector = $('select-source');
    selector.replaceChildren();
    galleryConfig.sources.forEach(source => {
        const option = document.createElement('option');
        option.value = source.id;
        option.textContent = source.label;
        selector.appendChild(option);
    });
    selector.value = activeSource.id;
    $('source-control').hidden = galleryConfig.sources.length < 2;
    document.querySelectorAll('.configured-source-path').forEach(element => { element.textContent = activeSource.path; });
    warnings.push(...resolved.warnings);
    if (warnings.length) {
        console.warn('FolderFrame settings:', warnings);
        $('config-notice').textContent = warnings.join(' ');
        $('config-notice').hidden = false;
    }
}

function updateControlStates() {
    const sortLabels = { newest: 'Newest', oldest: 'Oldest', filename: 'Filename' };
    $('sort-label').textContent = sortLabels[sortMode];
    const dateSourceDescription = sortDateSource === 'capture'
        ? 'image capture date with file modification date fallback'
        : 'file modification date';
    $('btn-sort').title = `Sorting: ${sortLabels[sortMode]}${sortMode === 'filename' ? '' : ` by ${dateSourceDescription}`}. Click to cycle Newest, Oldest, Filename.`;
    $('btn-sort').setAttribute('aria-label', `Sort: ${sortLabels[sortMode]}. Change sorting`);
    const densityLabels = { compact: 'Compact', comfortable: 'Comfortable', spacious: 'Spacious' };
    const densityButton = $('btn-grid-density');
    if (densityButton) {
        $('grid-density-label').textContent = densityLabels[gridDensity];
        densityButton.title = `Thumbnail size: ${densityLabels[gridDensity]}. Click to cycle Compact, Comfortable, Spacious.`;
        densityButton.setAttribute('aria-label', `Thumbnail size: ${densityLabels[gridDensity]}. Change thumbnail size`);
    }
    selectInterval.value = String(slideshowInterval);
    imageModeText.textContent = imageMode === 'fit' ? 'Fit' : 'Original';
    btnImageMode.querySelector('.fit-mode-icon').hidden = imageMode !== 'fit';
    btnImageMode.querySelector('.original-mode-icon').hidden = imageMode === 'fit';
    btnImageMode.setAttribute('aria-pressed', String(imageMode === 'original'));
    btnImageMode.setAttribute('aria-label', `Image sizing: ${imageMode === 'fit' ? 'Fit' : 'Original'}`);
    btnImageMode.title = imageMode === 'fit' ? 'Fit image to screen. Click for original size.' : 'Show image at original size. Click to fit screen.';
    btnShuffle.classList.remove('is-active');
    btnShuffle.setAttribute('aria-pressed', String(shuffleEnabled));
    btnShuffle.querySelector('.shuffle-on-icon').hidden = !shuffleEnabled;
    btnShuffle.querySelector('.shuffle-off-icon').hidden = shuffleEnabled;
    btnShuffle.querySelector('.button-label').textContent = shuffleEnabled ? 'Shuffle' : 'Shuffle Off';
    btnAutoRefresh.title = `Automatically rescan every ${refreshInterval} seconds`;
    btnAutoRefresh.hidden = isPublishedManifestActive();
    btnAutoRefresh.classList.remove('is-active');
    btnAutoRefresh.setAttribute('aria-pressed', String(autoRefreshEnabled));
    btnAutoRefresh.querySelector('.button-label').textContent = autoRefreshEnabled ? 'Auto Refresh On' : 'Auto Refresh Off';
    const manualRefreshBusy = Boolean(manualRefreshRequest && !manualRefreshRequest.completed && !manualRefreshRequest.retryable);
    $('refresh-grid-label').textContent = manualRefreshBusy ? 'Refreshing…' : 'Refresh';
    btnRefreshGrid.title = activeSource?.refreshUrl && isPublishedManifestActive()
        ? 'Scan for media changes and load the updated library'
        : isPublishedManifestActive()
            ? 'Refresh the published media index. New files appear after it is regenerated.'
            : 'Refresh the current library';
    btnRefreshGrid.setAttribute('aria-label', manualRefreshBusy ? 'Refreshing library' : 'Refresh');
    btnRefreshGrid.disabled = isScanning || manualRefreshApplying || manualRefreshBusy;
    btnViewMode.classList.remove('is-active');
    btnViewMode.setAttribute('aria-pressed', String(galleryViewMode === 'all'));
    if (btnCopyFilename) btnCopyFilename.disabled = !mediaFiles.length || isGridViewActive;
    // Like the other toggle buttons, the label describes the CURRENT state.
    btnViewMode.querySelector('.button-label').textContent = galleryViewMode === 'all' ? 'All Pics' : 'By Folder';
    btnViewMode.title = galleryViewMode === 'all'
        ? 'Currently showing all media recursively — click to browse by folder'
        : 'Currently browsing by folder — click to show all media recursively';
    btnTvMode.classList.remove('is-active');
    btnTvMode.setAttribute('aria-pressed', String(tvModeEnabled));
    btnTvMode.querySelector('.button-label').textContent = tvModeEnabled ? 'TV Mode On' : 'TV Mode';
    updatePhotoInfoAvailability();
    syncPlayButton();
}

function imageClipboardAvailable() {
    return Boolean(window.isSecureContext && navigator.clipboard?.write && typeof ClipboardItem !== 'undefined');
}

function updateMediaActions(filepath, filename, forceVideo = false) {
    btnDownload.href = filepath;
    btnDownload.download = filename;
    btnDownload.setAttribute('aria-label', `Download ${filename}`);
    const copyable = isImageFile(filepath) && !forceVideo;
    btnRotate.disabled = true;
    btnCopyLink.disabled = true;
    if (btnCopyFilename) btnCopyFilename.disabled = true;
    const clipboardAvailable = imageClipboardAvailable();
    btnCopyLink.hidden = !showCopyButton || !clipboardAvailable;
    if (btnCopyFilename) btnCopyFilename.hidden = btnCopyLink.hidden;
    btnCopyLink.setAttribute('aria-label', copyable ? `Copy image ${filename}` : 'Copy Image is unavailable for video');
    btnCopyLink.title = !copyable ? 'Copy Image is unavailable for video'
        : !clipboardAvailable ? 'Copy Image requires HTTPS or a trusted local context'
        : 'Copy displayed image after it loads';
    updatePhotoInfoAvailability(forceVideo);
}

function updateGalleryHeaderLayout() {
    if (!gridHeader || !gridHeaderMain || !gridActions) return;
    const available = gridHeader.clientWidth;
    if (!available) return; // The viewer hides the gallery, so there is nothing to measure yet.
    // Refresh stays in the options menu with a text label.
    const controls = [
        { button: $('btn-grid-density'), home: gridDensitySlot, menu: gridDensityMenuSlot },
        { button: $('btn-sort'), home: gridSortSlot, menu: gridSortMenuSlot },
        { button: $('btn-view-mode'), home: gridViewModeSlot, menu: gridViewModeMenuSlot }
    ].filter(control => control.button && control.home && control.menu);

    // Start with the full desktop toolbar. If the navigation and actions cannot
    // share one line, move controls into Options one at a time, least essential first.
    controls.forEach(({ button, home }) => {
        if (button.parentElement !== home) home.appendChild(button);
        button.setAttribute('role', 'button');
    });
    const doesNotFit = () => (gridHeaderMain.scrollWidth || 0) + (gridActions.scrollWidth || 0) + 18 > available;
    controls.forEach(({ button, menu }) => {
        if (!doesNotFit()) return;
        menu.appendChild(button);
        button.setAttribute('role', 'menuitem');
    });
    gridHeader.classList.toggle('actions-collapsed', controls.some(({ button, menu }) => button.parentElement === menu));
}

function sizeOptionsMenu(menu) {
    if (menu.hidden) return;
    const top = menu.getBoundingClientRect?.().top;
    if (Number.isFinite(top)) {
        menu.style.setProperty('--options-menu-top', `${Math.ceil(top)}px`);
    }
}

function setViewerOptionsOpen(open) {
    const expanded = Boolean(open);
    const wasOpen = !viewerOptionsMenu.hidden;
    viewerOptionsMenu.hidden = !expanded;
    btnViewerOptions.setAttribute('aria-expanded', String(expanded));
    if (expanded) {
        sizeOptionsMenu(viewerOptionsMenu);
        void viewerSession?.offerCompatiblePlayback?.();
    }
    if (expanded !== wasOpen) resetIdleTimer();
}

function mobileViewerControls() {
    return window.matchMedia?.('(max-width: 900px)').matches ?? (window.innerWidth || 1024) <= 900;
}

function positionPhotoInfoPanel() {
    if (!photoInfoPanel || photoInfoPanel.hidden) return;
    const header = $('overlay-header');
    const bottom = header?.getBoundingClientRect?.().bottom;
    if (Number.isFinite(bottom)) {
        const top = Math.max(8, Math.ceil(bottom + 7));
        photoInfoPanel.style.top = `${top}px`;
        photoInfoPanel.style.maxHeight = `calc(100dvh - ${top + 12}px - env(safe-area-inset-bottom))`;
    }
}

function updatePhotoInfoPlacement() {
    if (!btnPhotoInfo || !photoInfoDesktopSlot || !photoInfoMenuSlot) return;
    const mobile = mobileViewerControls();
    const slot = mobile ? photoInfoMenuSlot : photoInfoDesktopSlot;
    if (btnPhotoInfo.parentElement !== slot) slot.appendChild(btnPhotoInfo);
    if (mobile) btnPhotoInfo.setAttribute('role', 'menuitem');
    else btnPhotoInfo.removeAttribute('role');
    positionPhotoInfoPanel();
}

function currentExifSidecar() {
    const file = mediaFiles[currentIndex];
    return file ? persistentExifUrls.get(file) || null : null;
}

function photoInfoEligible(forceVideo = reclassifiedVideoActive) {
    const file = mediaFiles[currentIndex];
    return Boolean(showExifPanel && controlsEnabled && !tvModeEnabled && !isGridViewActive && file &&
        isImageFile(file) && !forceVideo && currentExifSidecar());
}

function updatePhotoInfoAvailability(forceVideo = reclassifiedVideoActive) {
    if (!btnPhotoInfo) return;
    updatePhotoInfoPlacement();
    const eligible = photoInfoEligible(forceVideo);
    btnPhotoInfo.hidden = !eligible;
    if (!eligible && !photoInfoPanel.hidden) closePhotoInfo({ resume: false });
}

function clearExifSummaryCache() {
    exifRequest?.controller.abort();
    exifRequest = null;
    exifSummaryCache.clear();
}

function cacheExifSummary(url, summary) {
    exifSummaryCache.delete(url);
    exifSummaryCache.set(url, summary);
    while (exifSummaryCache.size > EXIF_CACHE_LIMIT) exifSummaryCache.delete(exifSummaryCache.keys().next().value);
}

function exifString(value, limit = 200) {
    if (typeof value !== 'string') return null;
    const cleaned = value.replace(/\0/g, '').trim();
    return cleaned ? cleaned.slice(0, limit) : null;
}

function exifNumber(value, min, max, { integer = false, includeMin = false } = {}) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value > max || (includeMin ? value < min : value <= min)) return null;
    if (integer && !Number.isInteger(value)) return null;
    return value;
}

function tidyNumber(value, digits = 2) {
    return Number(value.toFixed(digits)).toString();
}

function formatExposure(value) {
    const seconds = exifNumber(value, 0, 86400);
    if (seconds === null) return null;
    if (seconds < 1) {
        const reciprocal = 1 / seconds;
        if (reciprocal >= 2) {
            const rounded = reciprocal >= 10 ? Math.round(reciprocal) : Math.round(reciprocal * 10) / 10;
            if (Math.abs(rounded - reciprocal) / reciprocal <= .025) return `1/${tidyNumber(rounded, 1)} s`;
        }
    }
    return `${tidyNumber(seconds, seconds < .01 ? 4 : seconds < 1 ? 3 : 2)} s`;
}

function validOffset(value) {
    const offset = exifString(value, 6);
    const match = offset?.match(/^([+-])(\d{2}):(\d{2})$/);
    if (!match || Number(match[2]) > 23 || Number(match[3]) > 59) return null;
    return offset;
}

function recordedCaptureTime(summary) {
    const details = summary.captureDateDetails && typeof summary.captureDateDetails === 'object' && !Array.isArray(summary.captureDateDetails)
        ? summary.captureDateDetails : {};
    const raw = exifString(details.raw, 64);
    const match = raw?.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/);
    let value = null;
    if (match) {
        const numbers = match.slice(1).map(Number);
        const probe = new Date(Date.UTC(numbers[0], numbers[1] - 1, numbers[2], numbers[3], numbers[4], numbers[5]));
        const valid = probe.getUTCFullYear() === numbers[0] && probe.getUTCMonth() === numbers[1] - 1 &&
            probe.getUTCDate() === numbers[2] && probe.getUTCHours() === numbers[3] &&
            probe.getUTCMinutes() === numbers[4] && probe.getUTCSeconds() === numbers[5];
        if (valid) value = `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}:${match[6]}`;
    }
    const subsecond = exifString(details.subsecond, 12);
    if (value && subsecond && /^\d+$/.test(subsecond)) value += `.${subsecond}`;
    const offset = validOffset(details.timezoneOffset) || validOffset(details.timezoneOffsetRaw);
    if (value) {
        if (details.utcAssumed === true) return { value, secondary: 'Timezone unknown' };
        return { value: offset ? `${value} ${offset}` : value };
    }
    const captureDate = exifNumber(summary.captureDate, -8640000000000000, 8640000000000000, { includeMin: true });
    if (captureDate === null) return null;
    const date = new Date(captureDate);
    if (!Number.isFinite(date.getTime())) return null;
    return { value: date.toISOString().replace('T', ' ').replace(/\.000Z$/, ' UTC'), secondary: 'Recorded timezone unavailable' };
}

function normalizeExifSummary(payload, includeGps = showGps) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Invalid photo information');
    const rows = [];
    const add = (label, value, secondary = null) => { if (value) rows.push({ label, value, secondary }); };
    const captured = recordedCaptureTime(payload);
    if (captured) add('Captured', captured.value, captured.secondary);
    const make = exifString(payload.cameraMake);
    const model = exifString(payload.cameraModel);
    let camera = model || make;
    if (make && model && !model.toLocaleLowerCase().startsWith(make.toLocaleLowerCase())) camera = `${make} ${model}`;
    add('Camera', camera);
    add('Lens', exifString(payload.lensModel));
    add('Exposure', formatExposure(payload.exposureTime));
    const aperture = exifNumber(payload.fNumber, 0, 128);
    add('Aperture', aperture === null ? null : `ƒ/${tidyNumber(aperture, 2)}`);
    const iso = exifNumber(payload.iso, 0, 10000000, { integer: true });
    add('ISO', iso === null ? null : String(iso));
    const focal = exifNumber(payload.focalLength, 0, 100000);
    add('Focal length', focal === null ? null : `${tidyNumber(focal, 2)} mm`);
    const width = exifNumber(payload.imageWidth, 0, 1000000, { integer: true });
    const height = exifNumber(payload.imageHeight, 0, 1000000, { integer: true });
    add('Dimensions', width !== null && height !== null ? `${width} × ${height}` : null);
    const orientations = { 2:'Mirrored horizontally', 3:'Rotated 180°', 4:'Mirrored vertically',
        5:'Mirrored horizontally and rotated 270°', 6:'Rotated 90°',
        7:'Mirrored horizontally and rotated 90°', 8:'Rotated 270°' };
    const orientation = exifNumber(payload.orientation, 1, 8, { integer: true, includeMin: true });
    add('Orientation', orientation === null || orientation === 1 ? null : orientations[orientation]);
    if (includeGps && payload.gps && typeof payload.gps === 'object' && !Array.isArray(payload.gps)) {
        const latitude = exifNumber(payload.gps.latitude, -90, 90, { includeMin: true });
        const longitude = exifNumber(payload.gps.longitude, -180, 180, { includeMin: true });
        if (latitude !== null && longitude !== null) {
            const coordinate = (value, positive, negative) => `${Math.abs(value).toFixed(6)}° ${value < 0 ? negative : positive}`;
            const params = new URLSearchParams({ api: '1', query: `${latitude},${longitude}` });
            rows.push({
                label: 'Location',
                value: `${coordinate(latitude, 'N', 'S')}, ${coordinate(longitude, 'E', 'W')}`,
                href: `https://www.google.com/maps/search/?${params.toString()}`
            });
        }
    }
    return rows;
}

function renderPhotoInfoRows(rows) {
    photoInfoContent.replaceChildren();
    if (!rows.length) {
        const empty = document.createElement('p');
        empty.className = 'photo-info-state';
        empty.textContent = 'No photo information available';
        photoInfoContent.appendChild(empty);
        return;
    }
    const list = document.createElement('dl');
    list.className = 'photo-info-list';
    rows.forEach(row => {
        const term = document.createElement('dt'); term.textContent = row.label;
        const value = document.createElement('dd');
        if (row.href) {
            const link = document.createElement('a');
            link.className = 'photo-info-link';
            link.href = row.href;
            link.textContent = row.value;
            link.setAttribute('title', 'Open location on Google Maps');
            link.setAttribute('aria-label', 'Open location on Google Maps');
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener noreferrer');
            link.addEventListener('click', event => event.stopPropagation());
            value.appendChild(link);
        } else value.textContent = row.value;
        if (row.secondary) {
            const detail = document.createElement('span'); detail.className = 'photo-info-secondary';
            detail.textContent = row.secondary; value.appendChild(detail);
        }
        list.appendChild(term); list.appendChild(value);
    });
    photoInfoContent.appendChild(list);
}

function renderPhotoInfoState(message, retry = false) {
    photoInfoContent.replaceChildren();
    const status = document.createElement('p'); status.className = 'photo-info-state'; status.textContent = message;
    photoInfoContent.appendChild(status);
    if (retry) {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'btn btn-secondary photo-info-retry'; button.textContent = 'Retry';
        button.addEventListener('click', () => loadPhotoInfo(true));
        photoInfoContent.appendChild(button);
    }
}

async function loadPhotoInfo(force = false) {
    const file = mediaFiles[currentIndex];
    const url = currentExifSidecar();
    if (!file || !url || photoInfoPanel.hidden || exifPanelFile !== file) return;
    if (!force && exifSummaryCache.has(url)) {
        const cached = exifSummaryCache.get(url);
        cacheExifSummary(url, cached);
        renderPhotoInfoRows(normalizeExifSummary(cached));
        return;
    }
    exifRequest?.controller.abort();
    const controller = new AbortController();
    const request = { controller, file, url, loadId: mediaLoadId };
    exifRequest = request;
    renderPhotoInfoState('Loading photo information…');
    try {
        const payload = await resilience.request(url, { signal: controller.signal, timeout: EXIF_REQUEST_TIMEOUT, body: 'json' });
        if (exifRequest !== request || controller.signal.aborted || photoInfoPanel.hidden ||
            exifPanelFile !== file || mediaFiles[currentIndex] !== file || mediaLoadId !== request.loadId) return;
        const rows = normalizeExifSummary(payload);
        cacheExifSummary(url, payload);
        renderPhotoInfoRows(rows);
    } catch (error) {
        if (controller.signal.aborted || exifRequest !== request) return;
        renderPhotoInfoState('Could not load photo information', true);
    } finally {
        if (exifRequest === request) exifRequest = null;
    }
}

function openPhotoInfo() {
    if (!photoInfoEligible()) return;
    setViewerOptionsOpen(false);
    exifPanelFile = mediaFiles[currentIndex];
    cancelSlideshowTimer();
    photoInfoPanel.hidden = false;
    btnPhotoInfo.setAttribute('aria-expanded', 'true');
    showUI();
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    positionPhotoInfoPanel();
    loadPhotoInfo();
}

function closePhotoInfo({ restoreFocus = false, resume = true } = {}) {
    if (!photoInfoPanel || photoInfoPanel.hidden) return;
    exifRequest?.controller.abort();
    exifRequest = null;
    photoInfoPanel.hidden = true;
    btnPhotoInfo.setAttribute('aria-expanded', 'false');
    exifPanelFile = null;
    if (resume && slideshowPlaying &&
        !isGridViewActive && isPhotoActive() && imageReady) startSlideshowTimer();
    if (restoreFocus) (mobileViewerControls() ? btnViewerOptions : btnPhotoInfo).focus?.();
    if (!isGridViewActive) resetIdleTimer();
}

function setGridOptionsOpen(open) {
    const expanded = Boolean(open);
    gridOptionsMenu.hidden = !expanded;
    btnGridOptions.setAttribute('aria-expanded', String(expanded));
    if (expanded) sizeOptionsMenu(gridOptionsMenu);
}

function imageClipboardBlob() {
    return new Promise((resolve, reject) => {
        if (!imageReady || !img.naturalWidth || !img.naturalHeight) return reject(new Error('Image is not ready'));
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
        const context = canvas.getContext?.('2d');
        if (!context) return reject(new Error('Canvas is unavailable'));
        try { context.drawImage(img, 0, 0); }
        catch (error) { return reject(error); }
        canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('Could not create clipboard image')), 'image/png');
    });
}


async function copyCurrentFilename() {
    const name = mediaFiles[currentIndex] ? mediaFiles[currentIndex].split('/').pop() : (mediaTitle?.textContent || '').trim();
    if (!name || name === 'Loading…') return;
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(name);
        } else {
            const ta = document.createElement('textarea');
            ta.value = name;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
        }
        if (btnCopyFilename) {
            const label = btnCopyFilename.querySelector('.button-label');
            const prev = label?.textContent;
            if (label) label.textContent = 'Copied';
            setTimeout(() => { if (label && prev) label.textContent = prev; }, 1200);
        }
    } catch (error) {
        console.warn('FolderFrame: could not copy filename.', error);
    }
}

async function copyCurrentImage() {
    if (!isPhotoActive() || btnCopyLink.disabled) return;
    const label = btnCopyLink.querySelector('.button-label');
    try {
        if (!window.isSecureContext || !navigator.clipboard?.write || typeof ClipboardItem === 'undefined') {
            throw new Error('Image clipboard requires a secure context');
        }
        // Start the clipboard write during the click's transient user activation.
        // Supplying the PNG as a promise prevents Firefox/Safari from losing that
        // activation while the canvas finishes encoding.
        const png = imageClipboardBlob();
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
        label.textContent = 'Copied';
        btnCopyLink.title = 'Image copied';
    } catch (error) {
        label.textContent = 'Copy Failed';
        btnCopyLink.title = 'Could not copy image; clipboard access may require HTTPS or permission';
    }
    setTimeout(() => { label.textContent = 'Copy Image'; btnCopyLink.title = 'Copy displayed image'; }, 1800);
}

function syncPlayButton() {
    playIcon.style.display = slideshowPlaying ? 'none' : 'inline';
    pauseIcon.style.display = slideshowPlaying ? 'inline' : 'none';
    slideshowText.textContent = slideshowPlaying ? 'Pause' : 'Play';
}

function clearImageBlobCache() { specialImagePool?.invalidate(); }
function removeCacheEntry(filepath) { specialImagePool?.invalidate(filepath); }
function detectContainer(arrayBuffer) {
    const b = new Uint8Array(arrayBuffer);
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'png';
    if (b.length >= 12 && ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'webp';
    if (b.length >= 6) {
        const gifSignature = ascii(b, 0, 6);
        if (gifSignature === 'GIF87a' || gifSignature === 'GIF89a') return 'gif';
    }

    // ISO Base Media File Format: size(4) + "ftyp" + major brand(4) + compatible brands.
    if (b.length >= 16 && ascii(b, 4, 8) === 'ftyp') {
        const brands = [];
        brands.push(ascii(b, 8, 12));
        for (let offset = 16; offset + 4 <= Math.min(b.length, 64); offset += 4) {
            brands.push(ascii(b, offset, offset + 4));
        }
        const avifBrands = new Set(['avif','avis']);
        if (brands.some(brand => avifBrands.has(brand))) return 'avif';
        const heifBrands = new Set(['heic','heix','hevc','hevx','heim','heis','mif1','msf1','avic']);
        if (brands.some(brand => heifBrands.has(brand))) return 'heic';
        const quickTimeBrands = new Set(['qt  ','isom','iso2','mp41','mp42','m4v ','M4V ','avc1','hvc1','hev1','dash','msdh','M4A ','3gp4','3g2a']);
        if (brands.some(brand => quickTimeBrands.has(brand))) return 'quicktime';
    }
    return 'unknown';
}

function reclassifiedContainerError(container, data) {
    return Object.assign(new Error(`Media container is ${container}, not an image`), {
        name: 'MediaReclassificationError', container, data
    });
}

function isQuickTimeReclassification(error) {
    return error?.name === 'MediaReclassificationError' && error.container === 'quicktime';
}

async function sniffContainer(filepath, signal) {
    try {
        const data = await resilience.request(filepath, {
            signal, timeout: MEDIA_TIMEOUT, body: 'arrayBuffer', cache: 'no-store',
            headers: { Range: 'bytes=0-63' }
        });
        return { container: detectContainer(data), data };
    } catch (error) {
        if (signal?.aborted || error.name === 'AbortError') throw error;
        return { container: 'unknown', data: null };
    }
}

// Local patch: hide Live Photo motion clips that are saved under an image name.
// Some copy/sync tools store the video half of an iPhone Live Photo as "IMG_1234.HEIC" even though the bytes
// are QuickTime video. The thumbnail maker cannot draw those (the library shows "Preview unavailable") and
// upstream plays them as "Live Photo motion". They are found by their contents, not their names: whenever a
// file with an image name turns out to be QuickTime, it is remembered here and skipped, in the library view
// and the slideshow, as long as there is another photo to show.
const motionClips = new Set();
function hasPlayableMedia() { return mediaFiles.some(file => !motionClips.has(file)); }
function firstPlayableIndex(index) {
    const n = mediaFiles.length;
    for (let step = 0; step < n; step++) {
        const candidate = (index + step) % n;
        if (!motionClips.has(mediaFiles[candidate])) return candidate;
    }
    return index;
}
function ascii(bytes, start, end) {
    return String.fromCharCode(...bytes.slice(start, end));
}

function mimeForFormat(format) {
    return ({ jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif' })[format] || '';
}

async function makeThumbnail(blob) {
    const temporary = URL.createObjectURL(blob);
    try {
        const image = new Image();
        await new Promise((resolve, reject) => {
            image.onload = resolve; image.onerror = () => reject(new Error('Thumbnail decode failed'));
            image.src = temporary;
        });
        const scale = Math.min(1, 480 / Math.max(image.naturalWidth, image.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
        return await new Promise((resolve, reject) => canvas.toBlob(
            result => result ? resolve(result) : reject(new Error('Thumbnail resize failed')), 'image/jpeg', 0.8));
    } finally { URL.revokeObjectURL(temporary); }
}
let heicDecoderPromise = null;
function loadHeicDecoder() {
    if (typeof globalThis.HeicTo === 'function') return Promise.resolve(globalThis.HeicTo);
    if (heicDecoderPromise) return heicDecoderPromise;

    heicDecoderPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'vendor/heic-to-1.5.2/heic-to.js';
        script.async = true;
        script.onload = () => typeof globalThis.HeicTo === 'function'
            ? resolve(globalThis.HeicTo)
            : reject(new Error('HEIC decoder library did not initialize'));
        script.onerror = () => reject(new Error('HEIC decoder library did not load'));
        document.head.appendChild(script);
    }).catch(error => {
        // A transient load failure may be retried by the next HEIC request.
        heicDecoderPromise = null;
        throw error;
    });
    return heicDecoderPromise;
}
async function decodeHeic(blob) {
    const decoder = await loadHeicDecoder();
    return decoder({ blob, type: 'image/jpeg', quality: 0.92 });
}
// Local patch: show HEIC photos from the server-made WebP copy when it is large enough.
// Browsers on Linux cannot display HEIC, so the original would be downloaded and converted in the
// browser (3MB decoder, several seconds). The server already writes a WebP copy for each photo
// (set FOLDERFRAME_THUMBNAIL_SIZE to about 2048). Returns that URL, or null to use the original route.
function loadImageEdge(url, signal) {
    return new Promise(resolve => {
        const probe = new Image();
        const finish = edge => { probe.onload = probe.onerror = null; resolve(edge); };
        probe.onload = () => finish(Math.max(probe.naturalWidth, probe.naturalHeight));
        probe.onerror = () => finish(0);
        signal?.addEventListener('abort', () => { probe.src = ''; finish(0); }, { once: true });
        probe.src = url;
    });
}
async function heicDisplaySource(filepath, signal, deps = {}) {
    const url = (deps.thumbnailUrl ?? persistentThumbnailUrl)(filepath);
    if (!url) return null;
    const wanted = deps.wantedEdge ?? Math.min(1600, Math.max(window.innerWidth || 0, window.innerHeight || 0, 1));
    try {
        const edge = await (deps.loadEdge ?? loadImageEdge)(url, signal);
        return edge >= wanted ? url : null;
    } catch { return null; }
}
function getImagePool() {
    if (!specialImagePool) specialImagePool = resilience.createImagePool({
        // Permit HTTP-cache reuse of bytes requested by the native image attempt.
        download: (file, signal) => resilience.request(file, { signal, timeout: MEDIA_TIMEOUT, body: 'arrayBuffer' }),
        decode: async data => {
            const format = detectContainer(data);
            if (['jpeg', 'png', 'webp', 'gif', 'avif'].includes(format)) return new Blob([data], { type: mimeForFormat(format) });
            if (format === 'quicktime') throw reclassifiedContainerError('quicktime', data);
            if (format !== 'heic') throw new Error('Unknown or corrupt image format');
            return decodeHeic(new Blob([data], { type: 'image/heic' }));
        },
        thumbnail: makeThumbnail,
        createURL: blob => URL.createObjectURL(blob), revokeURL: url => URL.revokeObjectURL(url)
    });
    return specialImagePool;
}
async function getSpecialImageURL(filepath, signal, kind = 'viewer') {
    const lease = await getImagePool().acquire(filepath, kind, signal);
    if (signal?.aborted) { lease.release(); throw resilience.abortError(); }
    if (signal) signal.addEventListener('abort', lease.release, { once: true });
    else lease.release();
    return lease.url;
}

async function scanDirectory(folder = currentFolder, options = {}) {
    const url = currentDirectoryUrl(folder);
    const normalized = folder.split('/').filter(Boolean).join('/');
    let directoryMtime = null;
    if (usesPublishedManifest()) {
        const indexed = await persistentDirectoryListing(normalized, options.signal);
        if (indexed) {
            options.onDiscovery?.('manifest');
            return indexed;
        }
    }
    if (isManifestOnlySource()) {
        throw persistentManifestError('The published media index does not contain this folder.');
    }
    options.onDiscovery?.('directory');
    if (!options.bypassCache && activeSource.scanCache) {
        const manifest = getScanManifest();
        const cached = manifest.directories[normalized];
        directoryMtime = await directoryModifiedTime(url, options.signal);
        if (directoryMtime != null && cached?.mtime === directoryMtime &&
            Array.isArray(cached.files) && Array.isArray(cached.folders)) {
            cached.checked = Date.now();
            return { filePaths: cached.files.map(file => file.path), folderNames: [...cached.folders], ignored: Boolean(cached.ignored) };
        }
    }
    const html = await resilience.request(url, { cache: 'no-store', timeout: DIRECTORY_TIMEOUT, ...options });
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const files = new Set();
    const folders = new Set();
    let ignored = false;

    for (const link of doc.querySelectorAll('a')) {
        const entry = settingsApi.listingEntry(link.getAttribute('href'), url);
        if (!entry) continue;
        if (entry.directory) {
            if (!isIgnoredDirectoryName(entry.name)) folders.add(entry.name);
        } else if (IGNORE_SENTINELS.has(entry.name.toLowerCase())) {
            ignored = true;
        } else if (!isIgnoredFileName(entry.name) && isMediaFile(entry.name)) {
            files.add(entry.name);
        }
    }

    if (ignored) { files.clear(); folders.clear(); }

    // Local patch: hide the .mov motion clip of an iPhone Live Photo when its still image sits in the
    // same folder. A clip matches a still when (a) the base names are the same (IMG_1234.HEIC + IMG_1234.MOV;
    // an edited still IMG_E1234 counts as IMG_1234), or (b) both names carry a date-time stamp
    // (IMG_20260903_120446, as written by Synology Photos "Rename by Date Taken") and the stamps are
    // within 2 seconds, because the clip and the still can be stamped a second apart.
    // Stand-alone videos are left alone. Upstream lists both files as separate items; this runs
    // after the folder's ignore rules so an ignored folder stays empty.
    // A converted copy written by the NAS converter (IMG_1234.frame.mp4) counts as the same item as IMG_1234.MOV.
    const baseOf = name => name.replace(/\.[^.]+$/, '').replace(/\.frame$/i, '').toLowerCase().replace(/^(img_)e(?=\d)/, '$1');
    const stampOf = name => {
        const match = /(?:^|[^0-9])(\d{4})(\d{2})(\d{2})[_ -]?(\d{2})(\d{2})(\d{2})(?:[^0-9]|$)/.exec(name);
        return match ? Date.UTC(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +match[6]) : null;
    };
    const stillBaseNames = new Set();
    const stillStamps = [];
    for (const name of files) {
        if (!isImageFile(name)) continue;
        stillBaseNames.add(baseOf(name));
        const stamp = stampOf(name);
        if (stamp !== null) stillStamps.push(stamp);
    }
    // Local patch: when a converted copy (X.frame.mp4) exists, hide the original video it was made from.
    const convertedBases = new Set();
    for (const name of files) if (/\.frame\.mp4$/i.test(name)) convertedBases.add(baseOf(name));
    for (const name of Array.from(files)) {
        if (/\.frame\.mp4$/i.test(name) || !isVideoFile(name)) continue;
        if (convertedBases.has(baseOf(name))) files.delete(name);
    }
    if (convertedOnly) {
        for (const name of Array.from(files)) {
            if (isVideoFile(name) && !/\.frame\.mp4$/i.test(name)) files.delete(name);
        }
    }
    for (const name of Array.from(files)) {
        if (!/\.(mov|frame\.mp4)$/i.test(name)) continue;
        const stamp = stampOf(name);
        if (stillBaseNames.has(baseOf(name)) ||
            (stamp !== null && stillStamps.some(still => Math.abs(still - stamp) <= 2000))) files.delete(name);
    }

    const filePaths = Array.from(files)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
        .map(filename => mediaUrlFor(filename, folder));
    const folderNames = Array.from(folders)
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

    if (!options.bypassCache && activeSource.scanCache) {
        const manifest = getScanManifest();
        manifest.directories[normalized] = {
            path: normalized, mtime: directoryMtime, checked: Date.now(),
            files: filePaths.map(path => {
                const metadata = modifiedDateCache.get(path);
                return { path, mtime: metadata?.date ?? null, size: metadata?.size ?? null,
                    captureDate: metadata?.captureDate ?? null,
                    thumbnailPath: persistentThumbnailUrl(path) };
            }),
            folders: folderNames, ignored
        };
        saveScanManifest();
    }

    return { filePaths, folderNames, ignored };
}

async function scanDirectoryRecursive(folder = currentFolder, visited = new Set(), listing = null, signal, onBatch = null, options = {}) {
    // Bounded breadth-first worker pool over a shared frontier list. A worker
    // handles exactly one directory's listing, pushes any discovered
    // subfolders back onto the shared frontier, then returns and frees its
    // slot — it never blocks waiting on its own children. That matters:
    // recursively scheduling a task that itself awaits Promise.all(children)
    // onto the same bounded queue can deadlock — once SCAN_SIBLING_CONCURRENCY
    // parent tasks all occupy a slot while waiting on children, no child can
    // ever be dequeued to unblock them. This flat design has no such wait
    // chain, so it can't deadlock regardless of tree width or depth.
    const files = [];
    const failedFolders = [];
    const frontier = [];
    const pendingByTop = new Map();
    let inFlight = 0, settled = false;
    let resolveDone, rejectDone;
    const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });

    const push = (path, depth, top) => {
        frontier.push({ path, depth, top });
        if (top != null) pendingByTop.set(top, (pendingByTop.get(top) || 0) + 1);
    };
    // A top-level (depth-1) subtree's onTopComplete fires once every item
    // pushed under it — itself plus every descendant — has finished, whether
    // that item succeeded, failed, or was skipped as already-visited.
    const settleTop = top => {
        if (top == null) return;
        const remaining = (pendingByTop.get(top) || 1) - 1;
        if (remaining <= 0) {
            pendingByTop.delete(top);
            try { options.onTopComplete?.(top); }
            catch (error) { fail(error); }
        }
        else pendingByTop.set(top, remaining);
    };
    const fail = error => { if (!settled) { settled = true; rejectDone(error); } };
    const finish = () => { if (!settled && !frontier.length && !inFlight) { settled = true; resolveDone(); } };

    frontier.push({ path: folder.split('/').filter(Boolean).join('/'), depth: 0, top: null, listing });

    async function run(item) {
        inFlight++;
        try {
            const normalized = item.path;
            if (signal?.aborted) throw resilience.abortError();
            if (visited.has(normalized)) return;
            visited.add(normalized);
            let dir;
            try {
                dir = item.listing || await scanDirectory(normalized, {
                    signal, bypassCache: options.bypassCache, onDiscovery: options.onDiscovery
                });
            } catch (error) {
                if (signal?.aborted || error?.name === 'AbortError') throw error;
                failedFolders.push(normalized);
                return;
            }
            // Another worker may have failed while this request was settling.
            // Do not publish late results after the overall scan has rejected.
            if (settled) return;
            const { filePaths, folderNames } = dir;
            if (dir.ignored) return;
            files.push(...filePaths);
            scannedFolders++; scannedFiles += filePaths.length;
            setScanProgress(`Scanning… ${scannedFolders} folders checked · ${scannedFiles} files found`);
            // onBatch can fire concurrently across workers (previously always
            // serial). Safe only because publishDiscovered (loadGallery) does
            // no `await` inside its own body — adding one there later would
            // introduce a race condition on the discovered/unpublished state.
            if (onBatch && filePaths.length) await onBatch(filePaths, normalized);
            for (const child of folderNames) {
                const childPath = normalized ? normalized + '/' + child : child;
                push(childPath, item.depth + 1, item.depth === 0 ? childPath : item.top);
            }
        } catch (error) {
            fail(error);
        } finally {
            settleTop(item.top);
            inFlight--;
            pump();
        }
    }

    function pump() {
        if (settled) return;
        while (inFlight < SCAN_SIBLING_CONCURRENCY && frontier.length) run(frontier.shift());
        finish();
    }

    pump();
    await done;
    return { files, failedFolders };
}

function compareFilenames(a, b) {
    const name = url => decodeURIComponent(url.split('/').pop());
    return name(a).localeCompare(name(b), undefined, { numeric: true, sensitivity: 'base' }) ||
        a.localeCompare(b);
}

async function sortMediaFiles(files, mode, refreshDates = false, signal) {
    if (signal?.aborted) throw resilience.abortError();
    if (mode === 'filename') return [...files].sort(compareFilenames);
    loadDateCache();
    trimDateCache();
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    // Bound the entire metadata pass, rather than waiting per file indefinitely.
    const timeout = setTimeout(() => controller.abort(), 8000);
    let cursor = 0;
    const now = Date.now();
    const dates = new Map();
    const effectiveDate = (file, metadata) => sortDateSource === 'capture' && !isVideoFile(file) &&
        Number.isFinite(metadata?.captureDate) ? metadata.captureDate : metadata?.date;
    try {
        const worker = async () => {
            while (cursor < files.length) {
                const file = files[cursor++];
                const cached = modifiedDateCache.get(file);
                if (!refreshDates && cached && now - cached.checked < DATE_CACHE_TTL) {
                    dates.set(file, effectiveDate(file, cached));
                    continue;
                }
                if (controller.signal.aborted) { dates.set(file, null); continue; }
                let date = null;
                try {
                    const response = await fetch(file, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
                    const header = response.ok ? response.headers?.get('Last-Modified') : null;
                    const parsed = header ? Date.parse(header) : NaN;
                    if (Number.isFinite(parsed)) date = parsed;
                } catch (error) {
                    // No metadata (including unsupported HEAD/CORS): keep the file, sorted last.
                }
                const updated = {
                    date,
                    captureDate: Number.isFinite(cached?.captureDate) ? cached.captureDate : null,
                    size: cached?.size ?? null,
                    checked: now
                };
                dates.set(file, effectiveDate(file, updated));
                if (!controller.signal.aborted) modifiedDateCache.set(file, updated);
            }
        };
        await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel); saveDateCache(); }
    if (signal?.aborted) throw resilience.abortError();
    const missing = files.filter(file => dates.get(file) == null).length;
    const sourceDescription = sortDateSource === 'capture'
        ? 'image capture date with file modification date fallback'
        : 'file modification date';
    $('btn-sort').title = `Sorting: ${mode === 'newest' ? 'Newest' : 'Oldest'} by ${sourceDescription}. ${missing} files without usable dates sort last by filename. Click to change sorting.`;
    return [...files].sort((a, b) => {
        const left = dates.get(a), right = dates.get(b);
        if (left == null && right != null) return 1;
        if (left != null && right == null) return -1;
        const difference = left != null && right != null ? (left - right) * (mode === 'newest' ? -1 : 1) : 0;
        return difference || compareFilenames(a, b);
    });
}

async function cycleSort() {
    if (isScanning) return;
    const modes = ['newest', 'oldest', 'filename'];
    sortMode = modes[(modes.indexOf(sortMode) + 1) % modes.length];
    updateControlStates();
    await loadGallery();
}

function cycleGridDensity() {
    // Purely a display re-layout of already-loaded mediaFiles/subfolders — no
    // rescan, no new network requests, safe to call directly on click.
    const order = ['compact', 'comfortable', 'spacious'];
    applyGridDensity(order[(order.indexOf(gridDensity) + 1) % order.length]);
    updateControlStates();
    savePreferences();
    if (isGridViewActive) renderGridView();
}

function showScanFailures(folders) {
    const notice = $('scan-failures');
    notice.hidden = !folders.length;
    $('scan-failure-text').textContent = folders.length
        ? 'Scan incomplete. Could not read: ' + folders.join(', ') + '. Previously loaded files from these folders were retained.'
        : '';
}

function parentFolder(folder) {
    const parts = folder.split('/').filter(Boolean);
    parts.pop();
    return parts.join('/');
}

function isMissingFolderError(error) {
    return error?.name === 'HTTPError' && (error.status === 404 || error.status === 410);
}

function handleMissingFolder(folder) {
    const parent = parentFolder(folder);
    scanSession?.abort();
    stopViewerSession(); stopGridSession(); stopSlideshow();
    mediaLoadId++;
    video.pause();
    clearMediaSource(video); clearMediaSource(img);
    mediaFiles = []; subfolders = []; currentIndex = 0;
    failedNavigation = null; warningReturnFolder = null;
    currentFolder = parent;
    missingFolderRecovery = { folder, parent };
    isGridViewActive = true;
    viewport.style.display = 'none';
    gridViewContainer.style.display = controlsEnabled ? 'flex' : 'none';
    thumbnailGrid.innerHTML = '';
    showScanFailures([]);
    $('warning-title').textContent = 'Album No Longer Available';
    $('warning-message').textContent = `The album “${folder}” was removed, renamed, or is no longer available.`;
    setScanStatus('Album no longer available', true);
    renderBreadcrumb();
    showWarning(true);
    savePreferences();
}

async function loadGallery({ preserveView = true, forceCacheClear = false, silent = false, automatic = false } = {}) {
    if (isScanning && silent) return;
    scanSession?.abort();
    const session = new AbortController();
    scanSession = session;
    const folder = currentFolder, mode = galleryViewMode;
    const current = () => scanSession === session && !session.signal.aborted;
    let usedManifest = false, usedDirectory = false;
    const noteDiscovery = discovery => {
        if (discovery === 'manifest') usedManifest = true;
        if (discovery === 'directory') usedDirectory = true;
    };
    isScanning = true;
    manifestFailureNotice = false;
    scannedFolders = 0; scannedFiles = 0;
    thumbnailGrid.setAttribute('aria-busy', 'true');
    btnRefreshGrid.disabled = true; $('btn-sort').disabled = true;
    $('scan-loading').hidden = false;
    const retryPublishedManifest = usesPublishedManifest() && (!automatic || runtimeDiscoveryMode !== 'directory');
    setRuntimeDiscoveryMode(retryPublishedManifest ? 'pending' : 'directory');
    if (retryPublishedManifest) resetPersistentManifest({ cacheBust: forceCacheClear });
    setScanStatus(retryPublishedManifest ? 'Loading library…' : 'Scanning folders…');
    try {
        const listing = await scanDirectory(folder, {
            signal: session.signal, bypassCache: forceCacheClear, onDiscovery: noteDiscovery
        });
        // Publish a bounded first batch as soon as the current directory is known.
        // Recursive discovery and final sorting continue below; viewer refreshes stay atomic.
        const progressive = mode === 'all' && isGridViewActive && !silent;
        const discovered = new Set(listing.filePaths);
        let unpublished = 0, lastPublish = 0;
        const publishDiscovered = async force => {
            // A higher batch threshold plus a minimum time gap between rebuilds
            // still bounds how often a publish fires at all; updateGridView()
            // (below) then decides whether this particular publish can extend
            // the grid in place instead of a full teardown-and-rebuild.
            const now = Date.now();
            if (!progressive || !current() || (!force && (unpublished < 400 || now - lastPublish < 2000))) return;
            lastPublish = now;
            const previousMediaFiles = mediaFiles;
            const preview = Array.from(discovered);
            mediaFiles = sortMode === 'filename' ? preview.sort(compareFilenames) : preview;
            subfolders = listing.folderNames;
            unpublished = 0;
            showWarning(false);
            renderBreadcrumb();
            updateGridView(previousMediaFiles);
        };
        if (progressive && listing.filePaths.length) {
            // The virtual grid remains bounded even if the directory itself is enormous.
            mediaFiles = listing.filePaths.slice(0, 100);
            subfolders = listing.folderNames;
            showWarning(false);
            renderBreadcrumb();
            renderGridView();
        }
        // Rough determinate progress: the initial listing already tells us how
        // many top-level sibling folders exist under this album, so completion
        // of each one's subtree (success or handled failure) can drive a real
        // percentage instead of leaving the scan status text-only.
        const totalTopFolders = listing.folderNames.length;
        let completedTopFolders = 0;
        if (mode === 'all' && totalTopFolders) setScanProgressBar(0);
        else setScanProgressBar(null);
        const result = mode === 'all'
            ? await scanDirectoryRecursive(folder, new Set(), listing, session.signal, async files => {
                for (const file of files) if (!discovered.has(file)) { discovered.add(file); unpublished++; }
                await publishDiscovered(false);
            }, {
                bypassCache: forceCacheClear,
                onDiscovery: noteDiscovery,
                onTopComplete: () => {
                    if (!current() || !totalTopFolders) return;
                    completedTopFolders++;
                    setScanProgressBar(Math.round((completedTopFolders / totalTopFolders) * 100));
                }
            })
            : { files: listing.filePaths, failedFolders: [] };
        if (!current()) return;
        setScanProgressBar(null);
        await publishDiscovered(true);
        // A failed descendant is unknown, not deleted. Preserve only its previous files.
        for (const file of mediaFiles) {
            if (result.failedFolders.some(path => file.startsWith(currentDirectoryUrl(path))) && !result.files.includes(file)) result.files.push(file);
        }
        const sorted = await sortMediaFiles(result.files, sortMode, forceCacheClear, session.signal);
        if (!current()) return;
        // Capture live viewer identity after awaits: the user may have advanced meanwhile.
        const viewed = mediaFiles[currentIndex];
        const wasGrid = isGridViewActive;
        const changed = JSON.stringify(sorted) !== JSON.stringify(mediaFiles) ||
            JSON.stringify(listing.folderNames) !== JSON.stringify(subfolders);
        mediaFiles = sorted; subfolders = listing.folderNames;
        const retained = viewed && mediaFiles.includes(viewed);
        currentIndex = retained ? mediaFiles.indexOf(viewed) : Math.min(currentIndex, Math.max(0, mediaFiles.length - 1));
        reconcileShuffleHistory();
        if (forceCacheClear) clearImageBlobCache();
        showScanFailures(result.failedFolders);
        failedNavigation = null;
        missingFolderRecovery = null;
        const empty = !result.failedFolders.length && mediaFiles.length === 0 &&
            (subfolders.length === 0 || !controlsEnabled);
        emptyFolderNotice = Boolean(empty && folder);
        $('warning-title').textContent = emptyFolderNotice ? 'Album Is Empty' : 'No Media Detected';
        $('warning-message').textContent = emptyFolderNotice
            ? 'No supported photos or videos remain in this album.'
            : (empty && isManifestOnlySource()
                ? 'The published media index contains no supported media. Regenerate and redeploy the index after adding files.'
                : 'No supported media found in the selected folder/view.');
        showWarning(empty);
        renderBreadcrumb();
        setScanStatus(result.failedFolders.length ? 'Scan incomplete — some folders unavailable' :
            (usedManifest ? 'Using published library' :
                `Folders scanned ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`),
            Boolean(result.failedFolders.length));
        if (!preserveView || (wasGrid && (changed || forceCacheClear)) || !mediaFiles.length) {
            renderGridView();
        } else if (!wasGrid && !retained) {
            enterFullScreenViewer(currentIndex);
        } else if (!wasGrid) {
            mediaIndex.textContent = `${currentIndex + 1} / ${mediaFiles.length}`;
        }
        updatePhotoInfoAvailability();
        savePreferences();
        return true;
    } catch (error) {
        if (!current() || error.name === 'AbortError') return;
        console.error('Directory scanning error:', error);
        // Recursive descendant failures are absorbed into failedFolders above.
        // Only a confirmed missing top-level/current album reaches this branch.
        if (folder && isMissingFolderError(error)) {
            handleMissingFolder(folder);
            return false;
        }
        if (isManifestOnlySource() && isPersistentManifestError(error)) {
            manifestFailureNotice = true;
            setScanStatus('Published library unavailable', true);
            showScanFailures([]);
            $('warning-title').textContent = 'Published Library Unavailable';
            $('warning-message').textContent = 'The published media index is missing, invalid, or incomplete. Regenerate and redeploy it, then choose Refresh.';
            showWarning(true);
            return false;
        }
        setScanStatus('Scan failed — check connection and retry', true);
        showScanFailures([folder || activeSource.label]);
        $('warning-title').textContent = 'Could not scan this folder';
        $('warning-message').textContent = 'Check the connection and directory listing, then choose Scan Again.';
        if (!mediaFiles.length && !subfolders.length) showWarning(true);
        return false;
    } finally {
        if (scanSession === session) {
            setRuntimeDiscoveryMode(isManifestOnlySource() ? 'manifest'
                : usedDirectory ? 'directory'
                : usedManifest ? 'manifest'
                : usesPublishedManifest() ? 'pending' : 'directory');
            isScanning = false;
            thumbnailGrid.setAttribute('aria-busy', 'false');
            btnRefreshGrid.disabled = false; $('btn-sort').disabled = false;
            $('scan-loading').hidden = true;
            setScanProgressBar(null);
        }
    }
}

function normalizeWorkerStatus(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.version !== 1) return null;
    if (!['running', 'complete', 'complete_with_warnings', 'failed'].includes(payload.outcome)) return null;
    const timestamp = payload.outcome === 'running' ? payload.startedAt : payload.completedAt;
    if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) return null;
    const normalized = { version: 1, outcome: payload.outcome,
        startedAt: typeof payload.startedAt === 'string' && Number.isFinite(Date.parse(payload.startedAt)) ? payload.startedAt : null,
        completedAt: typeof payload.completedAt === 'string' && Number.isFinite(Date.parse(payload.completedAt)) ? payload.completedAt : null };
    for (const key of ['runId', 'requestId']) {
        if (typeof payload[key] === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(payload[key])) normalized[key] = payload[key];
    }
    for (const key of ['mediaFiles', 'thumbnailsGenerated', 'thumbnailsCurrent', 'thumbnailsPruned',
        'previewFailures', 'unchangedFailuresSkipped', 'manifestDirectoriesListed', 'manifestDirectoriesReused',
        'manifestErrors', 'metadataExtracted', 'metadataReused', 'metadataWarnings', 'thumbnailPruneWarnings']) {
        if (Number.isFinite(payload[key]) && payload[key] >= 0) normalized[key] = Math.floor(payload[key]);
    }
    return normalized;
}

const WORKER_CURRENT_FAILURE_COUNTERS = [
    'previewFailures', 'thumbnailPruneWarnings', 'metadataWarnings', 'manifestErrors'
];

function classifyWorkerStatus(status) {
    const outcome = status?.outcome;
    if (outcome === 'failed' || outcome === 'running') return outcome;
    if (WORKER_CURRENT_FAILURE_COUNTERS.some(key => status?.[key] > 0)) return 'complete_with_warnings';
    const explicitCurrentZeros = WORKER_CURRENT_FAILURE_COUNTERS.every(key =>
        Object.prototype.hasOwnProperty.call(status || {}, key) && status[key] === 0);
    if (outcome === 'complete_with_warnings' && status?.unchangedFailuresSkipped > 0 && explicitCurrentZeros) {
        return 'complete';
    }
    return outcome;
}

function workerCompletionKey(status) {
    return status?.completedAt && ['complete', 'complete_with_warnings'].includes(status.outcome)
        ? status.completedAt : null;
}

function formatWorkerStatusAge(timestamp) {
    const elapsed = Math.max(0, Date.now() - Date.parse(timestamp));
    const minutes = Math.floor(elapsed / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
    const days = Math.floor(hours / 24);
    return `${days} day${days === 1 ? '' : 's'} ago`;
}

function renderWorkerStatus(status, { unavailable = false, newCompletion = false } = {}) {
    const configured = Boolean(activeSource?.workerStatusUrl);
    const visible = configured && controlsEnabled && !tvModeEnabled;
    $('worker-status-separator').hidden = !visible;
    workerStatusButton.hidden = !visible;
    if (!visible) {
        workerStatusDetails.hidden = true;
        workerStatusButton.setAttribute('aria-expanded', 'false');
        return;
    }
    workerStatusButton.classList.remove('is-running', 'is-warning', 'is-error', 'is-complete');
    let label = 'Library status';
    let summary = 'No server update status has been received yet.';
    let stateClass = '';
    let announcement = '';
    let announcementKey = '';
    const effectiveOutcome = classifyWorkerStatus(status);
    if (unavailable) {
        label = 'Status unavailable';
        summary = 'Update status is unavailable. The current library remains usable.';
        stateClass = 'is-warning';
    } else if (effectiveOutcome === 'running') {
        const stale = Date.now() - Date.parse(status.startedAt) > WORKER_STATUS_STALE_MS;
        label = stale ? 'Last reported updating' : 'Updating library';
        summary = stale
            ? `The server last reported an update ${formatWorkerStatusAge(status.startedAt)}. Current activity cannot be confirmed.`
            : 'The server is updating library metadata or previews. Current photos remain available.';
        stateClass = stale ? 'is-warning' : 'is-running';
        announcement = stale ? '' : 'Updating library. Current photos remain available.';
        announcementKey = stale ? '' : `running:${status.startedAt}`;
    } else if (effectiveOutcome === 'failed') {
        label = 'Update failed';
        summary = `The server update failed ${formatWorkerStatusAge(status.completedAt)}. The existing library remains available.`;
        stateClass = 'is-error';
        announcement = 'Library update failed. The existing library remains available.';
        announcementKey = `failed:${status.completedAt}`;
    } else if (effectiveOutcome === 'complete_with_warnings') {
        label = 'Update warnings';
        summary = `The server update completed with warnings ${formatWorkerStatusAge(status.completedAt)}.`;
        stateClass = 'is-warning';
        if (newCompletion) {
            announcement = 'Update completed with warnings. Refresh is available.';
            announcementKey = `complete:${status.completedAt}`;
        }
    } else if (effectiveOutcome === 'complete') {
        label = workerStatusPendingCompletion === workerCompletionKey(status) ? 'Update completed' : 'Library status';
        summary = `The last server update completed ${formatWorkerStatusAge(status.completedAt)}.`;
        stateClass = 'is-complete';
        if (newCompletion) {
            announcement = 'Update completed. Refresh is available.';
            announcementKey = `complete:${status.completedAt}`;
        }
    }
    if (stateClass) workerStatusButton.classList.add(stateClass);
    $('worker-status-label').textContent = label;
    $('worker-status-summary').textContent = summary;
    const plural = (count, singular, multiple = `${singular}s`) => `${count} ${count === 1 ? singular : multiple}`;
    const warningReasons = [];
    if (status?.previewFailures > 0) {
        warningReasons.push(plural(status.previewFailures, 'new preview failure in this scan', 'new preview failures in this scan'));
    }
    if (status?.thumbnailPruneWarnings > 0) {
        warningReasons.push(plural(status.thumbnailPruneWarnings, 'thumbnail cleanup warning'));
    }
    if (status?.metadataWarnings > 0) warningReasons.push(plural(status.metadataWarnings, 'metadata warning'));
    if (effectiveOutcome === 'failed' && status?.manifestErrors > 0) {
        warningReasons.push(plural(status.manifestErrors, 'manifest error'));
    }
    if (effectiveOutcome === 'complete_with_warnings' && !warningReasons.length) {
        warningReasons.push('The server reported warnings without detailed counts. Check the worker logs.');
    }
    $('worker-status-warnings').textContent = warningReasons.join(' · ');

    const counts = [];
    const addRoutineCount = (key, text) => {
        if (status?.[key] > 0 || (key === 'mediaFiles' && status?.[key] === 0)) counts.push(`${status[key]} ${text}`);
    };
    addRoutineCount('mediaFiles', 'media files');
    addRoutineCount('thumbnailsGenerated', 'thumbnails generated');
    addRoutineCount('thumbnailsCurrent', 'thumbnails reused');
    addRoutineCount('thumbnailsPruned', 'thumbnails pruned');
    addRoutineCount('metadataExtracted', 'metadata records extracted');
    addRoutineCount('metadataReused', 'metadata records reused');
    if (status?.unchangedFailuresSkipped > 0) {
        counts.push(`${plural(status.unchangedFailuresSkipped, 'previously unavailable preview skipped',
            'previously unavailable previews skipped')}. These files were not retried because they have not changed since the previous failure.`);
    }
    $('worker-status-counts').textContent = counts.join(' · ');
    const completion = workerCompletionKey(status);
    const reloadAvailable = Boolean(workerStatusPendingCompletion &&
        completion === workerStatusPendingCompletion && completion !== workerStatusAcknowledgedCompletion &&
        isPublishedManifestActive());
    workerStatusReload.hidden = !reloadAvailable;
    workerStatusButton.title = summary;
    workerStatusButton.setAttribute('aria-label', `${label}. ${summary}${warningReasons.length ? ` ${warningReasons.join(' ')}` : ''}`);
    if (announcement && announcementKey !== workerStatusLastAnnouncement) {
        $('worker-status-announcer').textContent = announcement;
        workerStatusLastAnnouncement = announcementKey;
    }
}

function handleWorkerStatus(payload) {
    const status = normalizeWorkerStatus(payload);
    if (!status) throw new Error('Unsupported worker status');
    const completion = workerCompletionKey(status);
    const completionTime = completion ? Date.parse(completion) : null;
    let newCompletion = false;
    if (!workerStatusBaselineEstablished) {
        workerStatusBaselineEstablished = true;
        if (completionTime !== null) workerStatusLastCompletionTime = completionTime;
    } else if (completionTime !== null && workerStatusLastCompletionTime !== null &&
        completionTime < workerStatusLastCompletionTime) {
        return { status: workerStatusLastPayload || status, newCompletion: false, ignored: true };
    } else if (completionTime !== null &&
        (workerStatusLastCompletionTime === null || completionTime > workerStatusLastCompletionTime)) {
        newCompletion = completion !== workerStatusAcknowledgedCompletion;
        workerStatusLastCompletionTime = completionTime;
        if (newCompletion) workerStatusPendingCompletion = completion;
    }
    workerStatusLastPayload = status;
    renderWorkerStatus(status, { newCompletion });
    reconcileManualRefresh(status);
    return { status, newCompletion };
}

async function applyPublishedRefresh(status = workerStatusLastPayload) {
    if (manualRefreshApplying) return false;
    manualRefreshApplying = true;
    updateControlStates();
    try {
        const completion = workerCompletionKey(status);
        const loaded = await loadGallery({ preserveView: true, forceCacheClear: true });
        if (loaded === false) return false;
        if (completion) {
            workerStatusAcknowledgedCompletion = completion;
            if (workerStatusPendingCompletion === completion) workerStatusPendingCompletion = null;
        }
        manualRefreshRequest = null;
        renderWorkerStatus(workerStatusLastPayload);
        return true;
    } finally {
        manualRefreshApplying = false;
        updateControlStates();
    }
}

function reconcileManualRefresh(status) {
    const request = manualRefreshRequest;
    if (!request || status?.requestId !== request.requestId) return;
    if (status.outcome === 'running') { request.started = true; updateControlStates(); return; }
    request.completed = true;
    request.result = status;
    if (status.outcome === 'failed') {
        manualRefreshRequest = null;
        setScanStatus('Refresh failed. The current library remains available; try again.', true);
        updateControlStates();
        return;
    }
    if (isGridViewActive) void applyPublishedRefresh(status);
    else {
        request.ready = true;
        setScanStatus('Refresh complete. The updated library will load when you return to Gallery.');
        updateControlStates();
    }
}

async function pollManualRefreshOutcome(generation = workerStatusGeneration, signal) {
    const request = manualRefreshRequest;
    if (!request || !activeSource?.refreshUrl || generation !== workerStatusGeneration) return false;
    const url = new URL(activeSource.refreshUrl);
    url.searchParams.set('requestId', request.requestId);
    try {
        const result = await resilience.request(url.href, { signal, timeout: 5000, body: 'json', cache: 'no-store' });
        if (generation !== workerStatusGeneration || manualRefreshRequest?.requestId !== request.requestId) return false;
        if (result?.state === 'queued' || result?.state === 'running') {
            request.retryable = false;
            request.started = result.state === 'running';
            setScanStatus('Refreshing…');
            updateControlStates();
            return true;
        }
        if ((result?.state === 'complete' || result?.state === 'failed') && result.requestId === request.requestId) {
            reconcileManualRefresh({ requestId: result.requestId,
                outcome: result.state === 'failed' ? 'failed' : result.outcome,
                completedAt: result.completedAt || new Date().toISOString() });
            return true;
        }
    } catch (error) {
        if (error.name === 'AbortError') return false;
        if (error.status === 404 && manualRefreshRequest === request) {
            request.retryable = true;
            request.started = false;
            setScanStatus('Refresh status is not available. Retry will safely reuse the same request.', true);
            updateControlStates();
        }
    }
    return false;
}

async function requestRefresh() {
    if (workerStatusPendingCompletion && isPublishedManifestActive()) { await applyPublishedRefresh(workerStatusLastPayload); return; }
    if (!activeSource?.refreshUrl || !isPublishedManifestActive()) { await loadGallery({ preserveView: true, forceCacheClear: true }); return; }
    if (manualRefreshRequest && !manualRefreshRequest.completed && !manualRefreshRequest.retryable) return;
    const sourceId = activeSource.id;
    const existing = manualRefreshRequest?.retryable && manualRefreshRequest.sourceId === sourceId
        ? manualRefreshRequest : null;
    const clientRequestId = existing?.requestId || globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const request = existing || { requestId: clientRequestId, sourceId, completed: false };
    manualRefreshRequest = request;
    request.retryable = false;
    setScanStatus('Refreshing…');
    updateControlStates();
    try {
        const response = await resilience.request(activeSource.refreshUrl, {
            method: 'POST', timeout: 8000, body: 'json', cache: 'no-store',
            headers: { 'Accept': 'application/json', 'X-FolderFrame-Request-ID': clientRequestId }
        });
        if (activeSource.id !== sourceId || manualRefreshRequest !== request) return;
        if (!response?.accepted || typeof response.requestId !== 'string') throw new Error('Invalid refresh acknowledgement');
        request.requestId = response.requestId;
        scheduleWorkerStatusPoll(workerStatusGeneration, 1000);
        void pollManualRefreshOutcome(workerStatusGeneration);
    } catch (error) {
        if (activeSource.id !== sourceId || manualRefreshRequest !== request) return;
        if (Number.isInteger(error.status)) {
            manualRefreshRequest = null;
            setScanStatus(`Refresh request failed: ${error.message}`, true);
        } else {
            request.retryable = true;
            setScanStatus('Refresh acknowledgement was not received. Retry will safely reuse the same request.', true);
            scheduleWorkerStatusPoll(workerStatusGeneration, 1000);
            void pollManualRefreshOutcome(workerStatusGeneration);
        }
        updateControlStates();
    }
}
function clearWorkerStatusTimer() {
    if (workerStatusTimer) clearTimeout(workerStatusTimer);
    workerStatusTimer = null;
}

function scheduleWorkerStatusPoll(generation, delay) {
    clearWorkerStatusTimer();
    if (generation !== workerStatusGeneration || document.hidden || !activeSource?.workerStatusUrl ||
        !controlsEnabled || tvModeEnabled) return;
    workerStatusTimer = setTimeout(() => pollWorkerStatus(generation), delay);
}

async function pollWorkerStatus(generation = workerStatusGeneration) {
    if (generation !== workerStatusGeneration || workerStatusRequestActive || document.hidden ||
        !activeSource?.workerStatusUrl || !controlsEnabled || tvModeEnabled) return false;
    workerStatusRequestActive = true;
    const controller = new AbortController();
    workerStatusController = controller;
    try {
        const payload = await resilience.request(activeSource.workerStatusUrl, {
            signal: controller.signal, timeout: 5000, body: 'json', cache: 'no-store'
        });
        if (generation !== workerStatusGeneration || controller.signal.aborted) return false;
        handleWorkerStatus(payload);
        await pollManualRefreshOutcome(generation, controller.signal);
        workerStatusFailures = 0;
        scheduleWorkerStatusPoll(generation, manualRefreshRequest ? 2000 : WORKER_STATUS_POLL_MS);
        return true;
    } catch (error) {
        if (generation !== workerStatusGeneration || controller.signal.aborted || error.name === 'AbortError') return false;
        workerStatusFailures = Math.min(workerStatusFailures + 1, 4);
        renderWorkerStatus(workerStatusLastPayload, { unavailable: true });
        await pollManualRefreshOutcome(generation, controller.signal);
        const delay = Math.min(WORKER_STATUS_MAX_BACKOFF_MS,
            WORKER_STATUS_POLL_MS * (2 ** workerStatusFailures));
        scheduleWorkerStatusPoll(generation, delay);
        return false;
    } finally {
        if (workerStatusController === controller) workerStatusController = null;
        workerStatusRequestActive = false;
    }
}

function stopWorkerStatusPolling({ reset = false } = {}) {
    workerStatusGeneration++;
    clearWorkerStatusTimer();
    workerStatusController?.abort();
    workerStatusController = null;
    workerStatusRequestActive = false;
    if (reset) {
        workerStatusFailures = 0;
        workerStatusBaselineEstablished = false;
        workerStatusLastCompletionTime = null;
        workerStatusAcknowledgedCompletion = null;
        workerStatusPendingCompletion = null;
        workerStatusLastPayload = null;
        workerStatusLastAnnouncement = '';
        manualRefreshRequest = null;
        manualRefreshApplying = false;
    }
}

function startWorkerStatusPolling({ reset = false } = {}) {
    stopWorkerStatusPolling({ reset });
    renderWorkerStatus(workerStatusLastPayload);
    if (!activeSource?.workerStatusUrl || !controlsEnabled || tvModeEnabled || document.hidden) return;
    const generation = workerStatusGeneration;
    pollWorkerStatus(generation);
}
function setScanStatus(text, isError = false) {
    if (scanStatus) {
        scanStatus.textContent = text;
        scanStatus.classList.toggle('is-error', isError);
    }
    $('scan-loading-text').textContent = text;
}

function setScanProgress(text) {
    $('scan-loading-text').textContent = text;
}

// Separate from setScanProgress/setScanStatus (which only ever touch text) so
// the folder/file-count text updates emitted from inside scanDirectoryRecursive
// can't accidentally clobber the bar's percentage, or vice versa.
function setScanProgressBar(percent) {
    const track = $('scan-progress-track');
    const fill = $('scan-progress-fill');
    if (!track || !fill) return;
    if (percent == null || Number.isNaN(percent)) {
        track.hidden = true;
        track.removeAttribute?.('aria-valuenow');
        return;
    }
    track.hidden = false;
    const value = Math.max(0, Math.min(100, percent));
    track.setAttribute('aria-valuenow', String(value));
    fill.style.width = value + '%';
}

// Local patch: the "Loading image..." note used to flash up for every photo. It now only appears when a
// load is still running after MEDIA_LOADING_NOTE_DELAY_MS, and never in TV mode (a photo frame has no
// one to read it). aria-busy and the text itself are still set immediately.
// This replaces upstream's version, which showed the note at once:
//     $('media-loading').hidden = !text || !controlsEnabled;
let MEDIA_LOADING_NOTE_DELAY_MS = 2500;
let mediaLoadingNoteTimer = null;
function setMediaLoading(text = '') {
    const note = $('media-loading');
    clearTimeout(mediaLoadingNoteTimer);
    mediaLoadingNoteTimer = null;
    note.hidden = true;
    $('media-loading-text').textContent = text;
    container.setAttribute('aria-busy', String(Boolean(text)));
    if (!text || !controlsEnabled || tvModeEnabled) return;
    mediaLoadingNoteTimer = setTimeout(() => {
        mediaLoadingNoteTimer = null;
        if (!tvModeEnabled) note.hidden = false;
    }, MEDIA_LOADING_NOTE_DELAY_MS);
}

function watchThumbnail(element, item, videoThumbnail = false) {
    const session = gridSession;
    let timer;
    item.classList.add('thumb-loading');
    const finish = () => {
        clearTimeout(timer);
        if (session?.controller.signal.aborted || element.resourceActive === false) return;
        element.thumbnailSettled = true;
        item.classList.remove('thumb-loading'); element.classList.add('thumb-loaded');
    };
    element.onload = finish;
    if (videoThumbnail) element.onloadeddata = finish;
    element.onerror = () => {
        if (element.generatedFallback) {
            const generatedFallback = element.generatedFallback;
            element.generatedFallback = null;
            generatedFallback().catch(() => element.onerror?.());
            return;
        }
        if (element.fallbackSrc) {
            const fallbackSrc = element.fallbackSrc;
            element.fallbackSrc = null;
            if (element.queueImageSource) element.queueImageSource(fallbackSrc);
            else { element.startDeadline(); element.src = fallbackSrc; }
            return;
        }
        finish();
        if (session?.controller.signal.aborted || element.resourceActive === false) return;
        item.classList.add('thumb-error');
        if (item.failedPreview) return;
        item.failedPreview = true;
        const fallback = document.createElement('span');
        fallback.className = 'thumbnail-unavailable'; fallback.textContent = 'Preview unavailable';
        // Local patch: also say which file it is, so a missing preview can be traced without opening the tile.
        if (element.alt) {
            const name = document.createElement('small');
            name.textContent = element.alt;
            fallback.appendChild(name);
        }
        item.appendChild(fallback);
        // Local patch: an image-named file that is really a Live Photo clip has no preview; drop its tile.
        const file = mediaFiles[Number(item.dataset?.mediaIndex)];
        if (file && isImageFile(file) && !motionClips.has(file)) {
            sniffContainer(file, session?.controller.signal).then(result => {
                if (result?.container !== 'quicktime') return;
                motionClips.add(file);
                item.hidden = true; item.style.display = 'none';
            }).catch(() => {});
        }
    };
    // Native lazy images start their deadline only once in preload range.
    element.startDeadline = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
            // Clear the failed request before the error handler starts a fallback.
            clearMediaSource(element);
            element.onerror?.();
        }, MEDIA_TIMEOUT);
    };
    element.cancelDeadline = () => clearTimeout(timer);
    const cleanup = () => {
        clearTimeout(timer);
        element.queueImageSource = null;
        element.thumbnailSettled = false;
        element.onload = element.onerror = element.onloadeddata = element.onloadedmetadata = null;
        element.pause?.(); clearMediaSource(element);
    };
    element.thumbnailCleanup = cleanup;
    session?.cleanups.add(cleanup);
}

function showWarning(show) {
    warningOverlay.style.display = show ? 'flex' : 'none';
    if (!show) return;
    const previous = $('btn-warning-previous');
    const root = $('btn-warning-root');
    const recovery = missingFolderRecovery;
    const manifestState = isManifestOnlySource();
    const confirmedAlbumState = Boolean(recovery || emptyFolderNotice || manifestFailureNotice || manifestState);
    previous.textContent = recovery ? 'Parent folder' : 'Previous location';
    previous.hidden = recovery ? !recovery.parent : warningReturnFolder === null || warningReturnFolder === currentFolder;
    root.hidden = recovery ? false : !currentFolder;
    btnRetryWarning.hidden = Boolean(recovery);
    btnRetryWarning.textContent = manifestState ? 'Refresh' : 'Scan Again';
    $('warning-source-summary').hidden = confirmedAlbumState;
    $('warning-server-help').hidden = confirmedAlbumState;
    $('warning-offline-note').hidden = confirmedAlbumState;
    $('warning-open-source').hidden = confirmedAlbumState;
    $('warning-open-source').href = activeSource.url;
}
function isPhotoActive() { return mediaFiles[currentIndex] ? isImageFile(mediaFiles[currentIndex]) && !reclassifiedVideoActive : false; }

function renderBreadcrumb() {
    breadcrumb.innerHTML = '';
    $('source-root-label').textContent = activeSource.label;

    const parts = currentFolder.split('/').filter(Boolean);
    $('breadcrumb-root-separator').hidden = parts.length === 0;
    $('gallery-path-bar').hidden = parts.length === 0;
    let running = '';
    const ancestors = parts.slice(0, -1);
    $('current-path-separator').hidden = ancestors.length === 0;
    ancestors.forEach((part, index) => {
        const sep = document.createElement('span');
        const middle = index > 0 && index < ancestors.length - 1;
        sep.className = `crumb-separator${middle ? ' crumb-middle' : ''}`;
        sep.textContent = '›';
        if (index > 0) breadcrumb.appendChild(sep);
        running = running ? `${running}/${part}` : part;
        const target = running;
        const crumb = document.createElement('button');
        crumb.className = `crumb breadcrumb-segment${index === 0 ? ' crumb-first' : middle ? ' crumb-middle' : ' crumb-tail'}`;
        crumb.textContent = part;
        crumb.addEventListener('click', () => navigateToFolder(target));
        breadcrumb.appendChild(crumb);
        if (index === 0 && ancestors.length > 2) {
            const ellipsis = document.createElement('span');
            ellipsis.className = 'crumb-ellipsis';
            ellipsis.textContent = '› …';
            ellipsis.setAttribute('aria-hidden', 'true');
            breadcrumb.appendChild(ellipsis);
        }
    });
    if (galleryViewMode === 'all') {
        gridPath.textContent = currentFolder ? parts[parts.length - 1] : 'All media';
    } else {
        gridPath.textContent = parts[parts.length - 1] || 'Sorted by folder';
    }
    gridPath.title = currentFolder || activeSource.label;
    gridPath.setAttribute('aria-current', currentFolder ? 'location' : 'false');
    updateGalleryHeaderLayout();
}

async function navigateToFolder(folder, { historyMode = 'push' } = {}) {
    scanSession?.abort();
    stopViewerSession(); stopGridSession();
    missingFolderRecovery = null;
    emptyFolderNotice = false;
    btnRetryWarning.hidden = false;
    const previousFolder = currentFolder;
    warningReturnFolder = previousFolder;
    gridReturn = null;
    currentFolder = folder;
    gridViewContainer.scrollTop = 0;
    currentIndex = 0;
    isGridViewActive = true;
    stopSlideshow();
    const succeeded = await loadGallery({ preserveView: false });
    if (succeeded === false && currentFolder === folder) {
        failedNavigation = folder;
        currentFolder = previousFolder;
        renderBreadcrumb(); renderGridView();
        if (historyMode === 'none') updateFolderHistory(previousFolder, 'replace');
        return false;
    }
    if (succeeded !== false && historyMode !== 'none' && folder !== previousFolder) {
        updateFolderHistory(folder, historyMode);
    }
    return succeeded !== false;
}

// Called from loadGallery's publishDiscovered instead of renderGridView()
// directly. Progressive discovery only ever adds files — the `discovered`
// Set it publishes from never shrinks — so mediaFiles is always
// previousMediaFiles plus new entries, though sorting can interleave those
// new entries anywhere (filename mode re-sorts the whole preview on every
// publish). Appending the tail without touching existing DOM tiles is only
// correct if every already-rendered index is unchanged between the old and
// new arrays — checked directly here rather than re-deriving it from sort
// rules, so this stays correct regardless of sort mode or future changes to
// how previews are ordered.
function formatVideoDuration(value) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
    const total = Math.floor(value);
    const seconds = total % 60;
    const minutes = Math.floor(total / 60) % 60;
    const hours = Math.floor(total / 3600);
    return hours
        ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
        : `${Math.floor(total / 60)}:${String(seconds).padStart(2, '0')}`;
}

function describeVideoDuration(value) {
    const total = Math.floor(value);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor(total / 60) % 60;
    const seconds = total % 60;
    const parts = [];
    if (hours) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
    if (minutes) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
    if (seconds || !parts.length) parts.push(`${seconds} second${seconds === 1 ? '' : 's'}`);
    return parts.join(' ');
}

function updateGridView(previousMediaFiles) {
    const session = gridSession;
    if (!session?.appendTiles || session.folder !== currentFolder || session.mode !== galleryViewMode ||
        !isGridViewActive || !gridVirtualizer || mediaFiles.length <= previousMediaFiles.length) {
        renderGridView();
        return;
    }
    const boundary = Math.min(gridVirtualizer.end, previousMediaFiles.length);
    for (let i = 0; i < boundary; i++) {
        if (previousMediaFiles[i] !== mediaFiles[i]) { renderGridView(); return; }
    }
    session.appendTiles(previousMediaFiles.length, mediaFiles.length);
}

function renderGridView() {
    closePhotoInfo({ resume: false });
    setViewerOptionsOpen(false);
    setGridOptionsOpen(false);
    stopViewerSession();
    const session = startGridSession();
    const returnPosition = !isGridViewActive && gridReturn &&
        gridReturn.folder === currentFolder && gridReturn.view === galleryViewMode ? gridReturn : null;
    let returnTile = null;
    setMediaLoading();
    if (!controlsEnabled) {
        gridViewContainer.style.display = 'none';
        if (mediaFiles.length) enterFullScreenViewer(currentIndex);
        else {
            mediaLoadId++;
            stopSlideshow();
            video.pause();
            viewport.style.display = 'none';
        }
        return;
    }
    mediaLoadId++;
    mediaFailed = false;
    videoErrorOverlay.style.display = 'none';
    isGridViewActive = true;
    if (manualRefreshRequest?.ready && !manualRefreshApplying) {
        void applyPublishedRefresh(manualRefreshRequest.result);
    }
    thumbnailGrid.innerHTML = '';
    const total = mediaFiles.length;
    const albums = galleryViewMode === 'folders' ? subfolders.length : 0;
    gridCount.textContent = galleryViewMode === 'all'
        ? `${total} File${total === 1 ? '' : 's'} • All Folders`
        : `${albums ? `${albums} Album${albums === 1 ? '' : 's'} • ` : ''}${total} File${total === 1 ? '' : 's'}`;

    // Album cards first when browsing by folder.
    const observeAlbum = galleryViewMode === 'folders' ? startAlbumPreviews() : null;
    if (galleryViewMode === 'folders') subfolders.forEach(folder => {
        const item = document.createElement('button');
        item.className = 'grid-item album-card';
        item.type = 'button';
        const albumFolder = currentFolder ? `${currentFolder}/${folder}` : folder;
        item.dataset.albumFolder = albumFolder;
        item.setAttribute('aria-label', `Open album ${folder}`);
        item.innerHTML = `
            <div class="album-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" width="54" height="54"><path fill="currentColor" d="M10 4H2c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h20c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2h-10l-2-2z"/></svg>
            </div>
            <div class="album-name">${escapeHtml(folder)}</div>
            <div class="album-subtitle">Open album</div>`;
        item.addEventListener('click', () => navigateToFolder(albumFolder));
        thumbnailGrid.appendChild(item);
        observeAlbum(item);
    });

    const observed = new Map();
    const updateThumbnail = (el, visible) => {
        const state = observed.get(el);
        if (!state) return;
        if (!visible) {
            if (!state.heic && (!el.thumbnailSettled || el.tagName === 'VIDEO') && state.controller) {
                el.resourceActive = false;
                el.cancelDeadline();
                state.controller.abort(); state.controller = null;
                clearMediaSource(el);
                el.classList.remove('thumb-loaded');
            }
            if (state.heic) {
                el.resourceActive = false;
                el.cancelDeadline();
                clearMediaSource(el); state.controller?.abort(); state.controller = null;
                el.classList.remove('thumb-loaded');
                state.video?.thumbnailCleanup?.();
                if (state.video) session.cleanups.delete(state.video.thumbnailCleanup);
                state.video?.remove(); state.video = null;
                if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
                state.objectUrl = null; el.style.display = '';
            }
            return;
        }
        if (state.controller) return;
        el.resourceActive = true;
        const owner = new AbortController();
        state.controller = owner;
        el.thumbnailSettled = false;
        if (el.tagName === 'VIDEO') {
            queueVideoThumbnail(el, state.file, owner.signal);
            return;
        }
        el.queueImageSource = source => queueNativeImageSource(el, source, owner.signal, {
            priority: NATIVE_IMAGE_PRIORITY.grid,
            onStart: el.startDeadline
        });
        if (state.heic) {
            const generated = persistentThumbnailUrl(state.file);
            if (generated) el.queueImageSource(generated);
            else el.onerror?.();
        } else {
            const generated = persistentThumbnailUrl(state.file);
            el.fallbackSrc = generated && !isVideoFile(state.file) ? state.file : null;
            el.queueImageSource(generated || state.file);
        }
    };
    // rootMargin used by both the IntersectionObserver below and the manual
    // catch-up check in createRange() — keep these in sync, they must agree.
    const OBSERVER_LOAD_MARGIN = 300;
    const isWithinLoadMargin = el => {
        const container = gridViewContainer.getBoundingClientRect();
        const rect = el.getBoundingClientRect();
        return rect.bottom >= container.top - OBSERVER_LOAD_MARGIN &&
            rect.top <= container.bottom + OBSERVER_LOAD_MARGIN &&
            rect.right >= container.left - OBSERVER_LOAD_MARGIN &&
            rect.left <= container.right + OBSERVER_LOAD_MARGIN;
    };
    if ('IntersectionObserver' in window) session.observer = new IntersectionObserver(entries => {
        if (session.controller.signal.aborted) return;
        entries.forEach(entry => updateThumbnail(entry.target, entry.isIntersecting));
    }, { root: gridViewContainer, rootMargin: `${OBSERVER_LOAD_MARGIN}px` });
    const observeImage = (el, file, heic = false, item = null) => {
        const state = { file, heic, item, controller: null, video: null, objectUrl: null, cleanup: null };
        state.cleanup = () => {
            state.controller?.abort(); state.video?.thumbnailCleanup?.();
            if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
        };
        observed.set(el, state);
        session.cleanups.add(state.cleanup);
        if (session.observer) session.observer.observe(el);
        else updateThumbnail(el, true);
    };

    const createVideoPreview = (item, file) => {
        const vid = document.createElement('video');
        watchThumbnail(vid, item, true);
        vid.preload = 'none';
        vid.disablePictureInPicture = true;
        vid.muted = true;
        vid.playsInline = true;
        item.mediaElement = vid;
        item.appendChild(vid);
        observeImage(vid, file, false, item);
        return vid;
    };
    const createMediaTile = index => {
        const file = mediaFiles[index];
        const filename = decodeURIComponent(file.split('/').pop());
        const item = document.createElement('button');
        item.className = 'grid-item media-tile';
        item.type = 'button';
        item.dataset.mediaIndex = String(index);
        item.setAttribute('aria-label', `Open ${filename}`);
        if (returnPosition?.file === file) returnTile = item;

        if (isVideoFile(file)) {
            const poster = persistentThumbnailUrl(file);
            if (poster) {
                const img = document.createElement('img');
                watchThumbnail(img, item);
                img.alt = filename;
                img.draggable = false;
                img.decoding = 'async';
                img.generatedFallback = async () => {
                    const state = observed.get(img);
                    if (!state || session.controller.signal.aborted || img.resourceActive === false) return;
                    session.observer?.unobserve?.(img);
                    state.cleanup();
                    session.cleanups.delete(state.cleanup);
                    img.thumbnailCleanup();
                    session.cleanups.delete(img.thumbnailCleanup);
                    observed.delete(img);
                    img.resourceActive = false;
                    img.remove();
                    const vid = createVideoPreview(item, file);
                    if (!session.observer || isWithinLoadMargin(item)) updateThumbnail(vid, true);
                };
                item.mediaElement = img;
                item.appendChild(img);
                observeImage(img, file, false, item);
            } else createVideoPreview(item, file);
            const badge = document.createElement('div');
            badge.className = 'video-badge';
            badge.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16"><path fill="currentColor" d="M8 5v14l11-7z"/></svg>';
            item.appendChild(badge);
            const duration = persistentVideoDurations.get(file);
            const durationText = formatVideoDuration(duration);
            if (durationText) {
                const durationBadge = document.createElement('span');
                durationBadge.className = 'video-duration-badge';
                durationBadge.textContent = durationText;
                durationBadge.setAttribute('aria-hidden', 'true');
                item.classList.add('has-video-duration');
                item.setAttribute('aria-label', `Open ${filename}, duration ${describeVideoDuration(duration)}`);
                item.appendChild(durationBadge);
            }
        } else if (isHeicFile(file)) {
            const imgEl = document.createElement('img');
            watchThumbnail(imgEl, item);
            imgEl.alt = filename;
            imgEl.draggable = false;
            imgEl.decoding = 'async';
            imgEl.dataset.heicSrc = file;
            imgEl.className = 'heic-thumb';
            observeImage(imgEl, file, true, item);
            item.mediaElement = imgEl;
            item.appendChild(imgEl);
            const fallback = document.createElement('div');
            fallback.className = 'heic-fallback';
            fallback.textContent = 'HEIC';
            item.appendChild(fallback);
        } else {
            const imgEl = document.createElement('img');
            watchThumbnail(imgEl, item);
            observeImage(imgEl, file, false, item);
            imgEl.alt = filename;
            imgEl.draggable = false;
            imgEl.loading = 'eager';
            imgEl.decoding = 'async';
            item.mediaElement = imgEl;
            item.appendChild(imgEl);
        }

        const caption = document.createElement('div');
        caption.className = 'grid-item-caption';
        if (galleryViewMode === 'all') {
            let relative = settingsApi.relativeMediaPath(activeSource, file);
            if (currentFolder) {
                const prefix = `${currentFolder}/`;
                if (relative.startsWith(prefix)) relative = relative.slice(prefix.length);
            }
            caption.textContent = relative;
        } else {
            caption.textContent = filename;
        }
        item.appendChild(caption);
        item.addEventListener('click', async () => {
            const current = mediaFiles.indexOf(file);
            if (current < 0) return;
            // Generated previews can outlive moved/deleted originals. Verify
            // only on activation, never by probing every tile during a scan.
            if (persistentThumbnailUrl(file)) {
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), DIRECTORY_TIMEOUT);
                try {
                    const response = await fetch(file, { method: 'HEAD', cache: 'no-store', signal: controller.signal });
                    if (response.status === 404 || response.status === 410) {
                        persistentThumbnailUrls.delete(file);
                        persistentExifUrls.delete(file);
                        modifiedDateCache.delete(file);
                        mediaFiles = mediaFiles.filter(candidate => candidate !== file);
                        setScanStatus(`Removed unavailable file: ${filename}`, true);
                        renderGridView();
                        return;
                    }
                } catch {
                    // Unsupported HEAD, CORS, timeout, and offline failures are
                    // inconclusive; preserve existing open-and-recover behavior.
                } finally { clearTimeout(timer); }
            }
            const latest = mediaFiles.indexOf(file);
            if (latest >= 0) enterFullScreenViewer(latest);
        });
        return item;
    };

    const virtualized = mediaFiles.length > GRID_BATCH_SIZE;
    const virtualWindow = document.createElement('div');
    virtualWindow.className = 'virtual-window';
    let topSpacer = null, bottomSpacer = null;
    if (virtualized) {
        topSpacer = document.createElement('div');
        topSpacer.className = 'virtual-spacer';
        topSpacer.setAttribute('aria-hidden', 'true');
        bottomSpacer = document.createElement('div');
        bottomSpacer.className = 'virtual-spacer';
        bottomSpacer.setAttribute('aria-hidden', 'true');
        thumbnailGrid.appendChild(topSpacer);
    }
    thumbnailGrid.appendChild(virtualWindow);
    if (virtualized) thumbnailGrid.appendChild(bottomSpacer);
    const renderedTiles = new Map();
    let renderedStart = 0, renderedEnd = 0;
    const runCleanup = cleanup => {
        if (!cleanup) return;
        session.cleanups.delete(cleanup);
        cleanup();
    };
    const releaseTile = (index, item) => {
        const element = item.mediaElement;
        if (element) {
            const state = observed.get(element);
            session.observer?.unobserve?.(element);
            runCleanup(state?.cleanup);
            runCleanup(element.thumbnailCleanup);
            observed.delete(element);
            element.resourceActive = false;
        }
        if (document.activeElement?.closest?.('.media-tile') === item) item.blur?.();
        item.remove();
        renderedTiles.delete(index);
    };
    const createRange = (start, end) => {
        const fragment = document.createDocumentFragment();
        const created = [];
        for (let index = start; index < end; index++) {
            const item = createMediaTile(index);
            renderedTiles.set(index, item);
            fragment.appendChild(item);
            created.push(item);
        }
        // The elements above are still detached (or only in this fragment) at
        // this point, so getBoundingClientRect() on them now would be
        // meaningless — this must wait until after the caller has actually
        // attached the fragment to the live DOM. requestAnimationFrame fires
        // after the current synchronous script (including that attachment)
        // completes, so by the time this runs the geometry is real.
        if (session.observer) requestAnimationFrame(() => {
            if (session.controller.signal.aborted) return;
            for (const item of created) {
                const element = item.mediaElement;
                if (element && observed.has(element) && !element.resourceActive && isWithinLoadMargin(item)) {
                    updateThumbnail(element, true);
                }
            }
        });
        return fragment;
    };
    // These two scale factors (0.778, 0.667) are the single source of truth
    // shared with styles.css's max-width:900px / max-width:560px breakpoints —
    // change one, change the other, or the CSS grid and this virtualizer's
    // spacer/row-height math will silently disagree on column count.
    const gridMetrics = () => {
        const width = thumbnailGrid.clientWidth || gridViewContainer.clientWidth || 1200;
        const scale = width <= 560 ? 0.667 : width <= 900 ? 0.778 : 1;
        // This is the same fractional minimum used by the CSS minmax() rule,
        // keeping virtual spacer rows aligned with the rendered column count.
        const min = gridTileMinPx * scale;
        const gap = width <= 900 ? 12 : 18;
        const columns = Math.max(1, Math.floor((width + gap) / (min + gap)));
        const card = Math.max(min, (width - gap * (columns - 1)) / columns);
        return { columns, rowHeight: card + gap };
    };
    const estimateSpacerHeight = count => {
        if (!count) return 0;
        const { columns, rowHeight } = gridMetrics();
        return Math.ceil(count / columns) * rowHeight;
    };
    const renderMediaWindow = (start, end) => {
        const preservedScrollTop = gridViewContainer.scrollTop;
        if (virtualized) {
            topSpacer.hidden = !start;
            topSpacer.style.height = start ? estimateSpacerHeight(start) + 'px' : '0px';
            bottomSpacer.hidden = end >= mediaFiles.length;
            bottomSpacer.style.height = end < mediaFiles.length
                ? estimateSpacerHeight(mediaFiles.length - end) + 'px'
                : '0px';
        }
        const overlaps = renderedTiles.size && start < renderedEnd && end > renderedStart;
        if (!overlaps) {
            for (const [index, item] of [...renderedTiles]) releaseTile(index, item);
            virtualWindow.replaceChildren(createRange(start, end));
        } else {
            for (const [index, item] of [...renderedTiles]) {
                if (index < start || index >= end) releaseTile(index, item);
            }
            if (start < renderedStart) {
                const prependEnd = Math.min(renderedStart, end);
                virtualWindow.insertBefore(createRange(start, prependEnd), virtualWindow.firstChild);
            }
            if (end > renderedEnd) {
                const appendStart = Math.max(renderedEnd, start);
                virtualWindow.appendChild(createRange(appendStart, end));
            }
        }
        gridViewContainer.scrollTop = preservedScrollTop;
        renderedStart = start;
        renderedEnd = end;
        gridVirtualizer.start = start;
        gridVirtualizer.end = end;
    };
    const targetIndex = returnPosition?.file ? mediaFiles.indexOf(returnPosition.file) : -1;
    const initialStart = targetIndex >= 0
        ? Math.max(0, Math.floor(targetIndex / GRID_BATCH_SIZE) * GRID_BATCH_SIZE - GRID_BATCH_SIZE)
        : 0;
    gridVirtualizer = {
        start: initialStart,
        end: Math.min(mediaFiles.length, initialStart +
            (virtualized ? (targetIndex >= 0 ? GRID_WINDOW_SIZE : GRID_BATCH_SIZE) : mediaFiles.length)),
        jumpToStart() {
            document.activeElement?.closest?.('.grid-item')?.blur?.();
            if (virtualized) renderMediaWindow(0, Math.min(mediaFiles.length, GRID_BATCH_SIZE));
            gridViewContainer.scrollTop = 0;
        },
        jumpToEnd() {
            document.activeElement?.closest?.('.grid-item')?.blur?.();
            if (virtualized) {
                const start = Math.max(0, mediaFiles.length - GRID_WINDOW_SIZE);
                renderMediaWindow(start, mediaFiles.length);
            }
            // Read scrollHeight after replacing the window so one keypress lands
            // at the final geometry instead of relying on scroll anchoring.
            gridViewContainer.scrollTop = gridViewContainer.scrollHeight;
        },
        update() {
            if (!virtualized || !isGridViewActive || session.controller.signal.aborted) return;
            const { columns, rowHeight } = gridMetrics();
            const localTop = Math.max(0, gridViewContainer.scrollTop - (thumbnailGrid.offsetTop || 0));
            const firstVisible = Math.min(mediaFiles.length - 1,
                Math.max(0, Math.floor(localTop / rowHeight) * columns));
            const edgeBuffer = Math.floor(GRID_BATCH_SIZE / 2);
            if (firstVisible >= this.start + edgeBuffer && firstVisible < this.end - edgeBuffer) return;
            let start = Math.max(0,
                Math.floor(firstVisible / GRID_BATCH_SIZE) * GRID_BATCH_SIZE - GRID_BATCH_SIZE);
            start = Math.min(start, Math.max(0, mediaFiles.length - GRID_WINDOW_SIZE));
            const end = Math.min(mediaFiles.length, start + GRID_WINDOW_SIZE);
            if (start !== this.start || end !== this.end) renderMediaWindow(start, end);
        }
    };
    renderMediaWindow(gridVirtualizer.start, gridVirtualizer.end);

    // Called by updateGridView() — defined outside this closure — when a
    // progressive-scan publish only ever adds files to the tail of
    // mediaFiles (see updateGridView for the correctness check that
    // guarantees this). Grows the DOM/spacer incrementally instead of the
    // full teardown-and-rebuild this function normally does, so
    // already-rendered, already-loaded thumbnails are left completely
    // untouched — this is what fixes the progressive-scan flicker.
    session.appendTiles = (previousLength, newLength) => {
        if (!virtualized && newLength > GRID_BATCH_SIZE) {
            // This session started small enough to skip virtualization but
            // has now grown past the threshold. That transition needs a
            // full rebuild to correctly re-establish windowing; this only
            // happens once, right after the first small progressive batch.
            renderGridView();
            return;
        }
        gridCount.textContent = `${newLength} File${newLength === 1 ? '' : 's'} • All Folders`;
        if (!virtualized) {
            virtualWindow.appendChild(createRange(previousLength, newLength));
            gridVirtualizer.end = newLength;
            return;
        }
        if (gridVirtualizer.end < previousLength) {
            // Newest items land below the current window entirely — nothing
            // rendered needs to change, just grow the spacer to represent them.
            const remaining = newLength - gridVirtualizer.end;
            bottomSpacer.hidden = remaining <= 0;
            bottomSpacer.style.height = remaining > 0 ? estimateSpacerHeight(remaining) + 'px' : '0px';
            return;
        }
        // The window's tail already reaches the old end — newest items are
        // visible or about to scroll into view. Grow in place if there's
        // still room under the GRID_WINDOW_SIZE budget (existing tiles
        // untouched). If the window is already at capacity, slide it
        // forward via renderMediaWindow's existing prepend/release logic —
        // the same path scroll-driven updates already use — which only
        // releases tiles at the *front* of the window, farthest from the
        // tail the user is actively scrolled toward.
        const cappedEnd = Math.min(newLength, gridVirtualizer.start + GRID_WINDOW_SIZE);
        if (cappedEnd > gridVirtualizer.end) {
            virtualWindow.appendChild(createRange(gridVirtualizer.end, cappedEnd));
            gridVirtualizer.end = cappedEnd;
            const remaining = newLength - gridVirtualizer.end;
            bottomSpacer.hidden = remaining <= 0;
            bottomSpacer.style.height = remaining > 0 ? estimateSpacerHeight(remaining) + 'px' : '0px';
        } else {
            renderMediaWindow(Math.max(0, newLength - GRID_WINDOW_SIZE), newLength);
        }
    };

    gridViewContainer.style.display = 'flex';
    updateGalleryHeaderLayout();
    if (returnPosition) {
        gridViewContainer.scrollTop = returnPosition.scrollTop;
        if (returnTile) {
            const tileRect = returnTile.getBoundingClientRect?.();
            const gridRect = gridViewContainer.getBoundingClientRect?.();
            if (tileRect && gridRect && (tileRect.top < gridRect.top || tileRect.bottom > gridRect.bottom)) {
                returnTile.scrollIntoView({ block: 'nearest', behavior: 'instant' });
            }
            returnTile.focus?.({ preventScroll: true });
            returnTile.classList.add('returned-tile');
            setTimeout(() => returnTile.classList.remove('returned-tile'), 1800);
        }
        gridReturn = null;
    }
    viewport.style.display = 'none';
    $('overlay-header').style.display = 'none';
    navLeft.style.display = 'none';
    navRight.style.display = 'none';
    progressContainer.style.display = 'none';
    helpHint.style.display = 'none';
    video.pause();
    cancelSlideshowTimer();
    savePreferences();
}

function enterFullScreenViewer(index) {
    if (!mediaFiles.length) return;
    const openingViewer = isGridViewActive;
    if (openingViewer) stopGridSession();
    if (openingViewer && mediaFiles[index]) gridReturn = {
        folder: currentFolder, view: galleryViewMode,
        file: mediaFiles[index], scrollTop: gridViewContainer.scrollTop || 0
    };
    isGridViewActive = false;
    gridViewContainer.style.display = 'none';
    viewport.style.display = 'flex';
    $('overlay-header').style.display = 'flex';
    navLeft.style.display = 'flex';
    navRight.style.display = 'flex';
    progressContainer.style.display = 'block';
    helpHint.style.display = 'block';
    showMedia(index);
    if (openingViewer && shuffleEnabled) resetShuffleHistory();
    if (openingViewer) showUI();
}

function showMedia(index, { preservePhotoInfo = false, solo = false } = {}) {
    if (!mediaFiles.length) return;
    const keepPhotoInfoOpen = preservePhotoInfo && !photoInfoPanel.hidden;
    if (keepPhotoInfoOpen) {
        exifRequest?.controller.abort();
        exifRequest = null;
    } else closePhotoInfo({ resume: false });
    stopViewerSession();
    const session = { controller: new AbortController(), timer: null, progress: 0,
        videoMode: 'original', videoFallbackAttempted: false, heicFallbackAttempted: false };
    viewerSession = session;
    const loadId = ++mediaLoadId;
    const isCurrent = () => loadId === mediaLoadId && !isGridViewActive && !session.controller.signal.aborted;
    const clearWatchdog = () => { clearTimeout(session.timer); session.timer = null; };
    const watch = () => {
        if (session.timer) return;
        session.timer = setTimeout(() => {
            if (isCurrent() && !mediaFailed) showMediaError('timeout', mediaFiles[currentIndex], resilience.timeoutError('Media loading stalled'));
        }, MEDIA_TIMEOUT);
    };
    mediaFailed = false;
    imageReady = false;
    reclassifiedVideoActive = false;
    cancelSlideshowTimer();
    currentIndex = (index + mediaFiles.length) % mediaFiles.length;
    // Local patch: a known Live Photo motion clip with an image name is passed over (see motionClips).
    if (motionClips.has(mediaFiles[currentIndex]) && hasPlayableMedia()) {
        const target = firstPlayableIndex(currentIndex);
        if (target !== currentIndex) return showMedia(target, { preservePhotoInfo, solo });
    }
    const filepath = mediaFiles[currentIndex];
    // Local patch: location caption. The place is looked up now (prepare), but the caption on screen only
    // changes when the new photo itself appears (img.onload below), or is cleared when a video starts or an
    // error is shown. With ?pair=1 it waits until it is known whether a second photo is shown beside this one.
    const pairPending = pairEnabled && isPairable(filepath);
    currentPair = null;
    let captionFiles = isImageFile(filepath) ? [filepath] : [];
    if (!pairPending) locationCaption?.prepare(captionFiles);
    const filename = decodeURIComponent(filepath.split('/').pop());
    let displayName = galleryViewMode === 'all'
        ? settingsApi.relativeMediaPath(activeSource, filepath)
        : filename;

    imageRotation = 0;
    resetZoomAndPan();
    applyImageRotation();
    setMediaLoading(isHeicFile(filepath) ? 'Preparing HEIC image…' : isImageFile(filepath) ? 'Loading image…' : 'Loading video…');
    videoErrorOverlay.style.display = 'none';
    img.onload = null; img.onerror = null; img.style.display = 'none'; img.src = '';
    video.onended = null; video.ontimeupdate = null; video.onerror = null;
    video.onwaiting = null; video.onstalled = null; video.oncanplay = null; video.onplaying = null; video.onloadedmetadata = null;
    video.style.display = 'none'; video.pause(); video.src = '';
    mediaTitle.textContent = displayName;
    img.alt = filename;
    mediaIndex.textContent = `${currentIndex + 1} / ${mediaFiles.length}`;
    updateMediaActions(filepath, filename);
    if (keepPhotoInfoOpen && !photoInfoPanel.hidden) {
        exifPanelFile = filepath;
        renderPhotoInfoState('Loading photo information…');
        loadPhotoInfo();
    }

    const playVideoSource = (source, livePhoto = false, objectUrl = null) => {
        if (!isCurrent()) { if (objectUrl) URL.revokeObjectURL(objectUrl); return; }
        clearWatchdog();
        locationCaption?.show([]); // Local patch: no caption over a video
        img.onload = null; img.onerror = null; img.src = ''; img.style.display = 'none';
        container.classList.remove('grab-mode');
        reclassifiedVideoActive = livePhoto;
        if (livePhoto) {
            mediaTitle.textContent = `${displayName} (Live Photo motion)`;
            updateMediaActions(filepath, filename, true);
        }
        if (objectUrl) session.controller.signal.addEventListener('abort', () => URL.revokeObjectURL(objectUrl), { once: true });
        watch();
        video.src = source;
        video.style.display = 'block';
        video.controls = controlsEnabled && !tvModeEnabled;
        video.muted = !controlsEnabled;
        video.onwaiting = video.onstalled = () => { if (isCurrent() && !mediaFailed && !video.paused) { setMediaLoading('Buffering video…'); watch(); } };
        video.onpause = clearWatchdog;
        video.oncanplay = video.onplaying = () => { if (isCurrent() && !mediaFailed) { clearWatchdog(); setMediaLoading(); } };
        const tryCompatiblePlayback = async () => {
            if (!isCurrent() || session.videoMode !== 'original' || session.videoFallbackAttempted) return false;
            session.videoFallbackAttempted = true;
            session.videoFallbackPending = true;
            btnCompatiblePlayback.hidden = true;
            clearWatchdog();
            const fallback = await videoFallbackUrl(filepath, session.controller.signal).catch(() => null);
            session.videoFallbackPending = false;
            if (!isCurrent() || !fallback) return false;
            session.videoMode = 'transcoded';
            setMediaLoading('Preparing compatible video…');
            playVideoSource(fallback, livePhoto);
            return true;
        };
        if (session.videoMode === 'original') {
            session.offerCompatiblePlayback = async () => {
                const eligible = await compatibleVideoSource(filepath, session.controller.signal).catch(() => null);
                if (isCurrent()) btnCompatiblePlayback.hidden = !eligible || session.videoFallbackAttempted;
            };
            session.useCompatiblePlayback = async () => {
                if (btnCompatiblePlayback.hidden || session.videoFallbackAttempted) return;
                setViewerOptionsOpen(false);
                btnViewerOptions.focus();
                if (!await tryCompatiblePlayback() && isCurrent()) {
                    showMediaError(livePhoto ? 'live-photo' : 'video', filepath);
                }
            };
            if (!viewerOptionsMenu.hidden) void session.offerCompatiblePlayback();
        }
        video.onerror = async () => {
            if (!isCurrent() || session.videoFallbackPending) return;
            const error = video.error;
            if ([3, 4].includes(error?.code) && await tryCompatiblePlayback()) return;
            if (isCurrent()) showMediaError(livePhoto ? 'live-photo' : 'video', filepath, error);
        };
        // Local patch: a browser that cannot decode the video codec (HEVC on Raspberry Pi Chromium) can
        // play the audio and show a blank picture without raising any error. Treat "metadata loaded but
        // no picture dimensions" as unsupported and switch to the compatible stream automatically.
        video.onloadedmetadata = () => {
            if (isCurrent() && session.videoMode === 'original' && video.videoWidth === 0 && video.videoHeight === 0) {
                void tryCompatiblePlayback();
            }
        };
        const playbackMode = session.videoMode;
        const reportPlayFailure = err => {
            // Format errors are handled by MediaError, never inferred from a
            // rejected play() promise (which can simply be autoplay denial).
            if (isCurrent() && session.videoMode === playbackMode && !session.videoFallbackPending &&
                !mediaFailed && err.name !== 'AbortError' && err.name !== 'NotSupportedError' &&
                (!session.videoFallbackAttempted || err.name === 'NotAllowedError')) showMediaError(livePhoto ? 'live-photo' : 'video', filepath, err);
        };
        video.play().catch(err => {
            // Local patch: a frame that boots straight into a video has had no touch or click yet, so Chromium refuses
            // to start it with sound. Play it muted instead of showing an error; the next video starts with sound again
            // once anyone has tapped the screen (or always, if Chromium runs with --autoplay-policy=no-user-gesture-required).
            if (err?.name === 'NotAllowedError' && !video.muted && isCurrent() && session.videoMode === playbackMode) {
                video.muted = true;
                video.play().catch(reportPlayFailure);
                return;
            }
            reportPlayFailure(err);
        });
        video.onended = () => { if (isCurrent() && slideshowPlaying) nextSlideshowMedia(); };
        video.ontimeupdate = () => {
            if (!isCurrent()) return;
            if (video.currentTime !== session.progress) { session.progress = video.currentTime; clearWatchdog(); if (!video.paused) watch(); }
            if (slideshowPlaying && video.duration) progressBar.style.width = `${(video.currentTime / video.duration) * 100}%`;
        };
        cancelSlideshowTimer();
        progressBar.style.width = '0%';
    };

    if (isImageFile(filepath)) {
        img.classList.remove('mode-fit', 'mode-original');
        img.classList.add(imageMode === 'fit' ? 'mode-fit' : 'mode-original');
        container.classList.add('grab-mode');
        img.onload = () => {
            if (!isCurrent() || mediaFailed) return;
            clearWatchdog();
            imageReady = true;
            btnRotate.disabled = false;
            const clipboardAvailable = imageClipboardAvailable();
            btnCopyLink.hidden = !showCopyButton || !clipboardAvailable;
            if (btnCopyFilename) btnCopyFilename.hidden = btnCopyLink.hidden;
            btnCopyLink.disabled = !showCopyButton || !clipboardAvailable;
            if (btnCopyFilename) btnCopyFilename.disabled = !showCopyButton || !clipboardAvailable;
            btnCopyLink.title = clipboardAvailable ? 'Copy displayed image' : 'Copy Image requires HTTPS or a trusted local context';
            setMediaLoading();
            img.style.display = 'block'; mediaTitle.textContent = displayName;
            locationCaption?.show(captionFiles); // Local patch: the caption changes together with the photo
            applyImageRotation();
            if (slideshowPlaying) startSlideshowTimer();
        };
        // Local patch: this file has an image name but holds QuickTime video (a Live Photo motion clip).
        // Remember that and move on to a real photo; returns false (so the clip plays, as upstream does)
        // only when there is nothing else to show.
        const skipMotionClip = () => {
            motionClips.add(filepath);
            if (!hasPlayableMedia()) { motionClips.delete(filepath); return false; }
            showMedia(firstPlayableIndex(currentIndex + 1));
            return true;
        };
        img.onerror = async () => {
            if (!isCurrent()) return;
            if (session.heicPreflight || session.pairPreflight) return; // Local patch: ignore the stray error from clearing src while the WebP copy / a photo pair is prepared
            if (isHeicFile(filepath)) {
                if (session.heicFallbackAttempted) return showMediaError('heic', filepath);
                session.heicFallbackAttempted = true;
                clearWatchdog();
                setMediaLoading('Preparing HEIC image…');
                try {
                    // The pool downloads once, sniffs those same bytes, and
                    // converts only a genuine still. No extra range request.
                    const url = await getSpecialImageURL(filepath, session.controller.signal);
                    if (isCurrent()) queueNativeImageSource(img, url, session.controller.signal, {
                        priority: NATIVE_IMAGE_PRIORITY.viewer, onStart: watch
                    });
                } catch (error) {
                    if (!isCurrent() || error.name === 'AbortError') return;
                    if (isQuickTimeReclassification(error)) {
                        if (skipMotionClip()) return; // Local patch
                        const url = URL.createObjectURL(new Blob([error.data], { type: 'video/quicktime' }));
                        playVideoSource(url, true, url);
                    } else showMediaError('heic', filepath, error);
                }
                return;
            }
            const sniffed = await sniffContainer(filepath, session.controller.signal).catch(error => {
                if (error.name !== 'AbortError') console.warn('FolderFrame: media sniff failed.', filepath, error);
                return null;
            });
            if (!isCurrent()) return;
            if (sniffed?.container === 'quicktime') { if (!skipMotionClip()) playVideoSource(filepath, true); } // Local patch: skip it when there is something else to show
            else if (sniffed?.container === 'heic') {
                if (session.heicFallbackAttempted) return showMediaError('heic', filepath);
                session.heicFallbackAttempted = true;
                clearWatchdog();
                setMediaLoading('Preparing HEIC image…');
                try {
                    const url = await getSpecialImageURL(filepath, session.controller.signal);
                    if (isCurrent()) queueNativeImageSource(img, url, session.controller.signal, {
                        priority: NATIVE_IMAGE_PRIORITY.viewer, onStart: watch
                    });
                } catch (error) {
                    if (!isCurrent() || error.name === 'AbortError') return;
                    if (isQuickTimeReclassification(error)) {
                        if (skipMotionClip()) return; // Local patch
                        const url = URL.createObjectURL(new Blob([error.data], { type: 'video/quicktime' }));
                        playVideoSource(url, true, url);
                    } else showMediaError('heic', filepath, error);
                }
            } else showMediaError('image', filepath);
        };

        // Actual native loading is the capability test, including HEIC/HEIF.
        // Local patch: upstream called queueNativeImageSource(img, filepath, ...) directly. It is wrapped
        // in startNativeLoad() so the source can be either the WebP copy or the original file.
        const startNativeLoad = source => queueNativeImageSource(img, source, session.controller.signal, {
            priority: NATIVE_IMAGE_PRIORITY.viewer, onStart: watch
        });
        const startSingle = () => {
            if (isHeicFile(filepath) && persistentThumbnailUrl(filepath)) {
                // Local patch: prefer the large WebP copy; any failure falls back to the normal HEIC route.
                // (With no thumbnail configured nothing changes: the original loads immediately.)
                session.heicPreflight = true;
                heicDisplaySource(filepath, session.controller.signal)
                    .then(copy => { session.heicPreflight = false; if (isCurrent()) startNativeLoad(copy || filepath); });
            } else startNativeLoad(filepath);
        };
        if (pairPending && !solo && mediaFiles.length > 1) {
            // Local patch (?pair=1): find a partner and show both as one picture; on any problem show the photo alone.
            session.pairPreflight = true;
            const recorded = pairRecord.has(filepath) ? pairRecord.get(filepath) : undefined;
            const forced = recorded && mediaFiles.includes(recorded) ? recorded : null;
            const lastInHistory = !shuffleEnabled || shuffleHistoryIndex === shuffleHistory.length - 1;
            const context = { files: mediaFiles, index: currentIndex, shuffle: shuffleEnabled, seen: new Set(shuffleRound),
                newestCount: newestFirstCount, sortMode };
            const decide = recorded === undefined && lastInHistory;
            (recorded === null ? Promise.resolve(null) : resolvePair(filepath, { forced, decide, context }).catch(() => null))
                .then(async pair => {
                    const composite = pair ? await composePair(pair.images).catch(() => null) : null;
                    session.pairPreflight = false;
                    if (!isCurrent()) { if (composite) URL.revokeObjectURL(composite.url); return; }
                    if (!composite) {
                        if (recorded === undefined && decide) rememberPair(filepath, null);
                        locationCaption?.prepare(captionFiles);
                        return startSingle();
                    }
                    session.controller.signal.addEventListener('abort', () => URL.revokeObjectURL(composite.url), { once: true });
                    rememberPair(filepath, pair.partner);
                    currentPair = { lead: filepath, partner: pair.partner };
                    // The partner counts as shown: put it straight after the lead in the shuffle history.
                    if (shuffleEnabled && shuffleHistory[shuffleHistoryIndex] === filepath && shuffleHistory[shuffleHistoryIndex + 1] !== pair.partner) {
                        shuffleHistory = shuffleHistory.filter(file => file !== pair.partner);
                        shuffleHistoryIndex = shuffleHistory.indexOf(filepath);
                        shuffleHistory.splice(shuffleHistoryIndex + 1, 0, pair.partner);
                        shuffleRound.add(pair.partner);
                    }
                    displayName = `${displayName} + ${decodeURIComponent(pair.partner.split('/').pop())}`;
                    mediaTitle.textContent = displayName;
                    captionFiles = [filepath, pair.partner];
                    locationCaption?.prepare(captionFiles);
                    startNativeLoad(composite.url);
                });
        } else {
            if (pairPending) locationCaption?.prepare(captionFiles); // (otherwise already looked up above)
            startSingle();
        }
    } else {
        playVideoSource(filepath);
    }
    savePreferences();
}

function showMediaError(kind, filepath, error) {
    stopViewerSession();
    locationCaption?.show([]); // Local patch: no caption over an error message
    img.onload = null; img.onerror = null; img.src = '';
    video.onerror = null; video.onwaiting = null; video.onstalled = null;
    video.pause(); video.src = '';
    setMediaLoading();
    mediaFailed = true;
    cancelSlideshowTimer();
    progressBar.style.width = '0%';
    img.style.display = 'none';
    video.pause();
    video.style.display = 'none';
    let title = 'This image could not be opened';
    let message = 'The file may be unavailable, damaged, or in a format this browser cannot display.';
    let guidance = 'Retry after checking your connection, or open the original file to check it. Exporting a new JPEG or PNG copy may help.';
    if (kind === 'live-photo') {
        title = 'This Apple Live Photo motion clip could not be played';
        message = 'This file is QuickTime / HEVC video even though its filename looks like an image. This browser may not support its HEVC codec.';
        guidance = 'Open the original in an Apple-compatible player, or view the matching still image if it is present. Your original file is unchanged.';
    } else if (kind === 'heic' || (isHeicFile(filepath) && kind !== 'video')) {
        title = 'This HEIC / HEIF image could not be opened';
        message = 'FolderFrame could not prepare this image for your browser. The file may use an unsupported HEIC variant or be damaged.';
        guidance = 'Try opening the original in your photo app and exporting a JPEG or PNG copy. Your original file is unchanged.';
        if (error?.message === 'HEIC decoder library did not load') {
            message = 'The HEIC decoder is unavailable.';
            guidance = 'Reload the page. If this continues, check that vendor/heic-to-1.5.2/heic-to.js is hosted with the app and is not blocked.';
        } else if (/HTTP|fetch|network/i.test(error?.message || '')) {
            message = 'The image could not be downloaded.';
            guidance = 'Check your connection and that the file is still available, then retry.';
        }
    } else if (kind === 'video') {
        title = 'This video could not be played';
        message = 'The video format may be unsupported or the file may be unavailable.';
        guidance = 'Open the original in a video player to check it. For broader browser compatibility, export an MP4 copy using H.264 video and AAC audio.';
        if (error?.name === 'NotAllowedError') {
            title = 'Your browser paused video playback';
            message = 'Automatic playback was blocked. This does not mean the video is broken.';
            guidance = 'Choose Retry to start playback with a click. Embedded pages may also need permission to autoplay.';
        } else if (error?.code === 2) {
            message = 'The video download was interrupted by a network error.';
            guidance = 'Check your connection and that the file is still available, then retry.';
        } else if (error?.code === 1) {
            message = 'Video loading was interrupted.';
            guidance = 'Choose Retry to load the video again.';
        } else if (error?.code === 3) {
            message = 'The browser could not decode the video. Its codec may be unsupported, or the file may be damaged.';
        }
    }
    if (error?.name === 'TimeoutError') {
        title = 'Media took too long to load';
        message = error.message;
        guidance = 'Check your connection and retry. If HEIC processing remains stalled, reload the page. Other supported media can still play.';
    }
    $('media-error-title').textContent = title;
    $('media-error-filename').textContent = decodeURIComponent(filepath.split('/').pop());
    videoErrorText.textContent = message;
    videoErrorFfmpeg.textContent = guidance;
    $('media-error-original').href = filepath;
    $('btn-next-media-error').disabled = mediaFiles.length < 2;
    mediaTitle.textContent = decodeURIComponent(filepath.split('/').pop());
    videoErrorOverlay.style.display = 'flex';
    scheduleErrorAdvance();
    if (!slideshowPlaying) showUI();
    if (error?.name !== 'NotAllowedError' && error?.name !== 'TimeoutError') void dropMediaIfGone(filepath, mediaLoadId);
}

// Local patch: a file deleted from the NAS stays in the page's list until the next rescan (and the converted copy of a
// deleted video lingers for a minute or two as well). When the server says the file no longer exists (404/410), take it
// out of the list at once and carry on with the slideshow, instead of showing the error each time round.
async function mediaIsGone(filepath) {
    try {
        const response = await fetch(filepath, { method: 'HEAD', cache: 'no-store' });
        return response.status === 404 || response.status === 410;
    } catch { return false; }
}
async function dropMediaIfGone(filepath, loadId) {
    if (!await mediaIsGone(filepath)) return;
    const at = mediaFiles.indexOf(filepath);
    if (at < 0 || mediaFiles.length < 2) return;                 // keep the error screen if it was the only file
    const wasShown = loadId === mediaLoadId && mediaFiles[currentIndex] === filepath;
    mediaFiles = mediaFiles.filter(file => file !== filepath);
    if (wasShown) currentIndex = (at - 1 + mediaFiles.length) % mediaFiles.length;   // so "next" lands on the file after it
    else if (at < currentIndex) currentIndex--;
    reconcileShuffleHistory();
    if (wasShown && slideshowPlaying && !isGridViewActive) nextSlideshowMedia();
    else if (!isGridViewActive) mediaIndex.textContent = `${currentIndex + 1} / ${mediaFiles.length}`;
    void loadGallery({ preserveView: true, silent: true, automatic: true });   // bring the list in line with the server
}

function scheduleErrorAdvance() {
    if (!photoInfoPanel.hidden) return;
    cancelSlideshowTimer();
    $('media-error-status').textContent = slideshowPlaying
        ? (mediaFiles.length > 1 ? 'Slideshow continues: skipping this file in 3 seconds.' : 'Slideshow continues: retrying this file in 3 seconds.')
        : 'Choose Retry or another file. Press Play to continue the slideshow.';
    if (!slideshowPlaying || !mediaFailed || isGridViewActive) return;
    const loadId = mediaLoadId;
    slideshowTimer = setTimeout(() => {
        slideshowTimer = null;
        if (slideshowPlaying && mediaFailed && !isGridViewActive && loadId === mediaLoadId) nextSlideshowMedia();
    }, 3000);
}

function clearShuffleHistory() {
    shuffleHistory = [];
    shuffleHistoryIndex = -1;
    shuffleRound = new Set();
    shuffleAvoid = new Set();
}

function resetShuffleHistory() {
    const current = mediaFiles[currentIndex];
    shuffleHistory = current ? [current] : [];
    shuffleHistoryIndex = current ? 0 : -1;
}

function reconcileShuffleHistory() {
    if (!shuffleEnabled || !mediaFiles.length) {
        clearShuffleHistory();
        return;
    }
    const current = mediaFiles[currentIndex];
    const available = new Set(mediaFiles);
    const previousHistory = shuffleHistory;
    const previousIndex = shuffleHistoryIndex;
    let retainedIndex = -1;
    shuffleHistory = previousHistory.filter((file, index) => {
        if (!available.has(file)) return false;
        if (index === previousIndex) retainedIndex = index - previousHistory.slice(0, index).filter(entry => !available.has(entry)).length;
        return true;
    });
    if (retainedIndex >= 0) {
        shuffleHistoryIndex = retainedIndex;
    } else if (current && shuffleHistory.includes(current)) {
        shuffleHistoryIndex = shuffleHistory.lastIndexOf(current);
    } else {
        resetShuffleHistory();
    }
}

function ensureShuffleHistory() {
    reconcileShuffleHistory();
    if (shuffleHistory[shuffleHistoryIndex] !== mediaFiles[currentIndex]) resetShuffleHistory();
}

function showShuffleHistoryEntry({ preservePhotoInfo = false } = {}) {
    const file = shuffleHistory[shuffleHistoryIndex];
    const index = mediaFiles.indexOf(file);
    if (index >= 0) showMedia(index, { preservePhotoInfo });
}

function nextMedia({ preservePhotoInfo = false } = {}) {
    if (!shuffleEnabled || mediaFiles.length <= 1) return showMedia(sequentialNextIndex(mediaFiles, currentIndex, currentPair), { preservePhotoInfo });
    ensureShuffleHistory();
    // Local patch (?pair=1): the partner of the pair on screen has been shown already, so step over it.
    if (currentPair && currentPair.lead === shuffleHistory[shuffleHistoryIndex] && shuffleHistory[shuffleHistoryIndex + 1] === currentPair.partner) shuffleHistoryIndex++;
    if (shuffleHistoryIndex < shuffleHistory.length - 1) {
        shuffleHistoryIndex++;
        showShuffleHistoryEntry({ preservePhotoInfo });
        return;
    }
    shuffleRound.add(mediaFiles[currentIndex]);
    if (currentPair && currentPair.lead === mediaFiles[currentIndex]) shuffleRound.add(currentPair.partner);
    let seen = shuffleRound;
    let candidates = mediaFiles.filter(file => file !== mediaFiles[currentIndex] && !seen.has(file));
    // Local patch (?newest=<N>): once every photo has been shown, begin a new round so that the newest
    // photos lead again. (Upstream just keeps picking at random from everything.)
    if (!candidates.length && newestFirstCount) {
        const current = mediaFiles[currentIndex];
        shuffleHistory = [current];
        if (currentPair && currentPair.lead === current && mediaFiles.includes(currentPair.partner)) shuffleHistory.push(currentPair.partner);
        shuffleHistoryIndex = shuffleHistory.length - 1;
        shuffleRound = seen = new Set(shuffleHistory);
        shuffleAvoid = new Set();
        candidates = mediaFiles.filter(file => !seen.has(file));
    }
    // Local patch: everyone has been shown, so start a new round in which every photo is due again. The last few photos
    // of the old round are only kept out of the first few picks of the new one (none for a library of one or two).
    const holdBack = Math.min(5, Math.floor((mediaFiles.length - 1) / 2));
    if (!candidates.length) {
        shuffleRound = seen = new Set();
        shuffleAvoid = new Set([mediaFiles[currentIndex], ...(holdBack ? shuffleHistory.slice(-holdBack) : [])]);
        candidates = mediaFiles.filter(file => file !== mediaFiles[currentIndex]);
    }
    if (shuffleRound.size < holdBack) {
        const spaced = candidates.filter(file => !shuffleAvoid.has(file));
        if (spaced.length) candidates = spaced;
    }
    // Local patch (?newest=<N>): the newest photos not yet shown this round come before the random pick.
    const next = (sortMode === 'newest' ? pickNewestFirst(mediaFiles, mediaFiles[currentIndex], seen, newestFirstCount) : null) ||
        candidates[Math.floor(Math.random() * candidates.length)];
    if (!next) return;
    shuffleRound.add(next);
    shuffleHistory.push(next);
    if (shuffleHistory.length > SHUFFLE_HISTORY_LIMIT) shuffleHistory.shift();
    shuffleHistoryIndex = shuffleHistory.length - 1;
    showShuffleHistoryEntry({ preservePhotoInfo });
}

function prevMedia({ preservePhotoInfo = false } = {}) {
    if (!shuffleEnabled || mediaFiles.length <= 1) {
        if (!pairEnabled) return showMedia(currentIndex - 1, { preservePhotoInfo });
        const target = sequentialPrevTarget(mediaFiles, currentIndex, pairRecord); // Local patch (?pair=1)
        return showMedia(target.index, { preservePhotoInfo, solo: target.solo });
    }
    ensureShuffleHistory();
    if (shuffleHistoryIndex <= 0) return;
    shuffleHistoryIndex--;
    // Local patch (?pair=1): landing on the partner of an earlier pair means going back to the whole pair.
    if (shuffleHistoryIndex > 0 && pairRecord.get(shuffleHistory[shuffleHistoryIndex - 1]) === shuffleHistory[shuffleHistoryIndex]) shuffleHistoryIndex--;
    showShuffleHistoryEntry({ preservePhotoInfo });
}

function nextSlideshowMedia() { nextMedia(); }

function setShuffleEnabled(enabled) {
    const changed = shuffleEnabled !== enabled;
    shuffleEnabled = enabled;
    if (!enabled) clearShuffleHistory();
    else if (changed) resetShuffleHistory();
}

function toggleShuffle() {
    setShuffleEnabled(!shuffleEnabled);
    updateControlStates();
    savePreferences();
}

function applyTransform() {
    container.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
    const changed = zoom !== 1.0 || panX !== 0 || panY !== 0;
    btnResetZoom.disabled = !changed;
    container.classList.toggle('grabbing-mode', changed);
}
function resetZoomAndPan() { cancelTouchGesture(); zoom = 1.0; panX = 0; panY = 0; applyTransform(); }
function applyImageRotation() {
    let fitScale = 1;
    if (imageRotation % 180 && imageMode === 'fit' && img.naturalWidth && img.naturalHeight &&
        viewport.clientWidth && viewport.clientHeight) {
        // img.clientWidth/clientHeight under mode-fit's width:100%/height:100%
        // just report the container box, not the actual letterboxed photo
        // size object-fit:contain renders inside it — using the box size
        // here understates (or overstates) how large the rotated image can
        // actually be shown whenever the photo's aspect ratio doesn't match
        // the viewport's, which is nearly always. Compute the real displayed
        // content size from the image's natural dimensions instead, then
        // scale that (swapped, since a 90°/270° rotation swaps footprint
        // width and height) to fit the viewport.
        const contentWidth = Math.min(viewport.clientWidth, viewport.clientHeight * img.naturalWidth / img.naturalHeight);
        const contentHeight = contentWidth * img.naturalHeight / img.naturalWidth;
        // Do not cap this at 1: rotating a portrait into landscape leaves room
        // to enlarge the content while it still fits entirely in the viewport.
        fitScale = Math.min(viewport.clientWidth / contentHeight, viewport.clientHeight / contentWidth);
    }
    img.style.transform = `rotate(${imageRotation}deg) scale(${fitScale})`;
    img.style.transformOrigin = 'center center';
    btnRotate.setAttribute('aria-label', `Rotate photo clockwise. Current rotation: ${imageRotation} degrees`);
    btnRotate.title = `Rotate photo 90° clockwise (currently ${imageRotation}°)`;
}
function rotateImage() {
    if (!isPhotoActive() || mediaFailed) return;
    imageRotation = (imageRotation + 90) % 360;
    resetZoomAndPan();
    applyImageRotation();
}

function toggleImageMode() {
    imageMode = imageMode === 'fit' ? 'original' : 'fit';
    updateControlStates();
    if (isPhotoActive()) {
        img.classList.remove('mode-fit', 'mode-original');
        img.classList.add(imageMode === 'fit' ? 'mode-fit' : 'mode-original');
        resetZoomAndPan();
        applyImageRotation();
    }
    savePreferences();
}

function handleWheel(e) {
    if (!controlsEnabled) return;
    if (mediaFailed) return;
    if (!isPhotoActive()) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const rect = container.getBoundingClientRect();
    const mouseX = e.clientX - rect.left - rect.width / 2;
    const mouseY = e.clientY - rect.top - rect.height / 2;
    const prevZoom = zoom;
    const minZoom = imageMode === 'original' ? 0.1 : 1.0;
    zoom = Math.max(minZoom, Math.min(10.0, zoom * factor));
    if (zoom === 1.0 && imageMode !== 'original') { panX = 0; panY = 0; }
    else {
        panX = mouseX - (mouseX - panX) * (zoom / prevZoom);
        panY = mouseY - (mouseY - panY) * (zoom / prevZoom);
    }
    applyTransform();
}

function setupEventListeners() {
    let aboutPlayback = null;
    window.FolderFrameAbout?.init({
        onOpen() {
            aboutPlayback = { playing: slideshowPlaying, videoPlaying: !video.paused,
                file: mediaFiles[currentIndex], grid: isGridViewActive };
            setViewerOptionsOpen(false);
            setGridOptionsOpen(false);
            setSlideshowPlaying(false);
            video.pause();
            showUI();
            if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
        },
        onClose() {
            const previous = aboutPlayback;
            aboutPlayback = null;
            if (previous && !previous.grid && !isGridViewActive && previous.file === mediaFiles[currentIndex]) {
                setSlideshowPlaying(previous.playing);
                if (previous.videoPlaying && !isPhotoActive()) video.play().catch(() => {});
            }
            if (!isGridViewActive) resetIdleTimer();
        }
    });
    $('btn-sort').addEventListener('click', cycleSort);
    $('btn-grid-density')?.addEventListener('click', cycleGridDensity);
    $('btn-retry-scan').addEventListener('click', () => {
        if (failedNavigation !== null) { const target = failedNavigation; failedNavigation = null; return navigateToFolder(target); }
        return loadGallery({ forceCacheClear: true });
    });
    $('btn-gallery-home').addEventListener('click', async () => {
        galleryViewMode = 'folders';
        updateControlStates();
        await navigateToFolder('');
        savePreferences();
    });
    $('select-source').addEventListener('change', event => {
        const url = new URL(location.href);
        url.searchParams.set('source', event.target.value);
        url.searchParams.set('album', '');
        // A new load prevents old scans, media callbacks, and timers leaking
        // into the next source. Other explicit URL options are preserved.
        location.assign(url.href);
    });
    btnShowGrid.addEventListener('click', renderGridView);
    btnRefreshGrid.addEventListener('click', async () => requestRefresh());
    workerStatusButton.addEventListener('click', () => {
        workerStatusDetails.hidden = !workerStatusDetails.hidden;
        workerStatusButton.setAttribute('aria-expanded', String(!workerStatusDetails.hidden));
    });
    workerStatusReload.addEventListener('click', async event => {
        event.stopPropagation?.();
        const completion = workerCompletionKey(workerStatusLastPayload);
        const loaded = await applyPublishedRefresh(workerStatusLastPayload);
        if (loaded !== false && completion) {
            workerStatusAcknowledgedCompletion = completion;
            if (workerStatusPendingCompletion === completion) workerStatusPendingCompletion = null;
            renderWorkerStatus(workerStatusLastPayload);
            workerStatusDetails.hidden = true;
            workerStatusButton.setAttribute('aria-expanded', 'false');
        }
    });
    btnShuffle.addEventListener('click', toggleShuffle);
    btnAutoRefresh.addEventListener('click', () => { autoRefreshEnabled = !autoRefreshEnabled; updateControlStates(); startAutoRefreshTimer(); savePreferences(); });
    btnViewMode.addEventListener('click', async () => {
        scanSession?.abort();
        galleryViewMode = galleryViewMode === 'all' ? 'folders' : 'all';
        currentIndex = 0;
        stopSlideshow();
        updateControlStates();
        await loadGallery({ preserveView: false });
        savePreferences();
    });
    btnTvMode.addEventListener('click', toggleTvMode);
    navLeft.addEventListener('click', () => prevMedia({ preservePhotoInfo: true }));
    navRight.addEventListener('click', () => nextMedia({ preservePhotoInfo: true }));
    btnRotate.addEventListener('click', rotateImage);
    btnResetZoom.addEventListener('click', resetZoomAndPan);
    btnImageMode.addEventListener('click', toggleImageMode);
    btnCopyLink.addEventListener('click', copyCurrentImage);
    btnCopyFilename?.addEventListener('click', copyCurrentFilename);
    btnPhotoInfo.addEventListener('click', () => {
        if (photoInfoPanel.hidden) openPhotoInfo();
        else closePhotoInfo({ restoreFocus: true });
    });
    btnClosePhotoInfo.addEventListener('click', () => closePhotoInfo({ restoreFocus: true }));
    btnViewerOptions.addEventListener('click', () => setViewerOptionsOpen(viewerOptionsMenu.hidden));
    btnCompatiblePlayback.addEventListener('click', () => void viewerSession?.useCompatiblePlayback?.());
    btnGridOptions.addEventListener('click', () => setGridOptionsOpen(gridOptionsMenu.hidden));
    viewport.addEventListener('wheel', handleWheel, { passive: false });
    viewport.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
    viewport.addEventListener('touchstart', handleTouchStart, { passive: false });
    viewport.addEventListener('touchmove', handleTouchMove, { passive: false });
    viewport.addEventListener('touchend', handleTouchEnd);
    viewport.addEventListener('touchcancel', cancelTouchGesture);
    $('overlay-header').addEventListener('focusin', showUI);
    $('overlay-header').addEventListener('focusout', resetIdleTimer);
    btnPlayPause.addEventListener('click', toggleSlideshow);
    selectInterval.addEventListener('change', e => {
        slideshowInterval = Number(e.target.value);
        if (slideshowPlaying && isPhotoActive()) startSlideshowTimer();
        savePreferences();
    });
    btnFullscreen.addEventListener('click', toggleFullscreen);
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    btnRetryWarning.addEventListener('click', () => loadGallery({ preserveView: false, forceCacheClear: true }));
    $('btn-warning-previous').addEventListener('click', () => {
        const target = missingFolderRecovery ? missingFolderRecovery.parent : warningReturnFolder;
        if (target !== null) return navigateToFolder(target);
    });
    $('btn-warning-root').addEventListener('click', () => navigateToFolder(''));
    btnCloseVideoError.addEventListener('click', renderGridView);
    $('btn-retry-media-error').addEventListener('click', () => {
        removeCacheEntry(mediaFiles[currentIndex]);
        showMedia(currentIndex);
    });
    $('btn-next-media-error').addEventListener('click', nextMedia);

    window.addEventListener('keydown', e => {
        if ($('about-dialog')?.open || !controlsEnabled) return;
        if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
        if (e.key === 'Escape') {
            const [menu, opener, setOpen] = isGridViewActive
                ? [gridOptionsMenu, btnGridOptions, setGridOptionsOpen]
                : [viewerOptionsMenu, btnViewerOptions, setViewerOptionsOpen];
            if (!menu.hidden) {
                e.preventDefault();
                setOpen(false);
                opener.focus?.();
                return;
            }
        }
        if (e.target?.isContentEditable || e.target?.closest?.('a, select, input, textarea, video, [contenteditable]:not([contenteditable="false"])')) return;
        if (isGridViewActive) {
            if (e.key === 'Escape') {
                if (currentFolder) {
                    e.preventDefault();
                    navigateToFolder(parentFolder(currentFolder));
                }
                return;
            }
            const direction = { ArrowUp: -48, ArrowDown: 48, PageUp: -0.85, PageDown: 0.85 };
            if (!['Home', 'End', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key)) return;
            e.preventDefault();
            if (e.key === 'Home') gridVirtualizer?.jumpToStart?.() ?? (gridViewContainer.scrollTop = 0);
            else if (e.key === 'End') gridVirtualizer?.jumpToEnd?.() ?? (gridViewContainer.scrollTop = gridViewContainer.scrollHeight);
            else {
                const value = direction[e.key];
                gridViewContainer.scrollTop = Math.max(0, Math.min(gridViewContainer.scrollHeight,
                    gridViewContainer.scrollTop + (Math.abs(value) < 1 ? value * gridViewContainer.clientHeight : value)));
            }
            $('btn-back-to-top').hidden = gridViewContainer.scrollTop < 320;
            gridVirtualizer?.update();
            return;
        }
        const key = e.key.toLowerCase();
        if (!['arrowleft', 'arrowright', ' ', 'enter', 's', 'f', 't', 'r', 'g', 'escape'].includes(key)) return;
        // Enter and Space activate the focused button through the browser.
        if ((key === ' ' || key === 'enter') && e.target?.closest?.('button')) return;
        e.preventDefault();
        if (e.repeat && key !== 'arrowleft' && key !== 'arrowright') return;
        const browsingWithArrows = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
        if (e.key === 'ArrowLeft') prevMedia({ preservePhotoInfo: true });
        if (e.key === 'ArrowRight') nextMedia({ preservePhotoInfo: true });
        if (e.key === ' ') toggleSlideshow();
        if (e.key === 'Enter') toggleImageMode();
        if (e.key.toLowerCase() === 's') toggleShuffle();
        if (e.key.toLowerCase() === 'f') toggleFullscreen();
        if (e.key.toLowerCase() === 't') toggleTvMode();
        if (e.key.toLowerCase() === 'r') rotateImage();
        if (e.key === 'Escape' && !photoInfoPanel.hidden) {
            closePhotoInfo({ restoreFocus: true });
            return;
        }
        if (e.key.toLowerCase() === 'g' || e.key === 'Escape') renderGridView();
        // Arrow browsing must not keep waking or extending the viewer chrome.
        // Pointer movement remains the normal way to reveal hidden controls.
        if (!browsingWithArrows) resetIdleTimer();
    });

    window.addEventListener('mousemove', () => { if (!isGridViewActive) resetIdleTimer(); });
    let resizeFrame = null;
    window.addEventListener('resize', () => {
        if (resizeFrame) return;
        resizeFrame = requestAnimationFrame(() => {
            resizeFrame = null;
            updateGalleryHeaderLayout();
            updatePhotoInfoPlacement();
            updatePhotoInfoAvailability();
            sizeOptionsMenu(gridOptionsMenu);
            sizeOptionsMenu(viewerOptionsMenu);
            if (!isGridViewActive && isPhotoActive()) applyImageRotation();
        });
    });
    window.addEventListener('click', event => {
        if ($('about-dialog')?.open) return;
        if (!event.target?.closest?.('#viewer-options')) setViewerOptionsOpen(false);
        if (!photoInfoPanel.hidden && !event.target?.closest?.('#photo-info-panel, #btn-photo-info, #viewer-options, #nav-left, #nav-right')) {
            closePhotoInfo();
        }
        if (!event.target?.closest?.('#grid-options')) setGridOptionsOpen(false);
        if (!isGridViewActive) resetIdleTimer();
    });
    window.addEventListener('touchstart', () => { if (!isGridViewActive) resetIdleTimer(); });
    gridViewContainer.addEventListener('scroll', () => {
        $('btn-back-to-top').hidden = gridViewContainer.scrollTop < 320;
        gridVirtualizer?.update();
    }, { passive: true });
    $('btn-back-to-top').addEventListener('click', () => {
        if (gridViewContainer.scrollTo) gridViewContainer.scrollTo({ top: 0, behavior: 'smooth' });
        else gridViewContainer.scrollTop = 0;
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) stopWorkerStatusPolling();
        else {
            requestAutomaticRefresh();
            startWorkerStatusPolling();
        }
    });
}

function isAutomaticRefreshEffective() {
    return autoRefreshEnabled && !isPublishedManifestActive();
}

function clearAutoRefreshTimer() {
    autoRefreshGeneration++;
    if (autoRefreshTimer) clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
}

function requestAutomaticRefresh(generation = autoRefreshGeneration) {
    if (generation !== autoRefreshGeneration || !isAutomaticRefreshEffective()) return false;
    if (!document.hidden) loadGallery({ preserveView: true, silent: true, automatic: true });
    return true;
}

function reconcileAutoRefreshTimer() {
    if (!isAutomaticRefreshEffective()) {
        if (autoRefreshTimer) clearAutoRefreshTimer();
        return;
    }
    if (autoRefreshTimer) return;
    const generation = ++autoRefreshGeneration;
    autoRefreshTimer = setInterval(() => requestAutomaticRefresh(generation), refreshInterval * 1000);
}

function setRuntimeDiscoveryMode(mode) {
    const changed = runtimeDiscoveryMode !== mode;
    runtimeDiscoveryMode = mode;
    if (changed) updateControlStates();
    renderWorkerStatus(workerStatusLastPayload);
    reconcileAutoRefreshTimer();
}

function startAutoRefreshTimer() {
    reconcileAutoRefreshTimer();
}

async function toggleTvMode() {
    closePhotoInfo({ resume: false });
    tvModeEnabled = !tvModeEnabled;
    video.controls = controlsEnabled && !tvModeEnabled;
    if (tvModeEnabled) {
        stopWorkerStatusPolling();
        renderWorkerStatus(workerStatusLastPayload);
        imageMode = 'fit';
        setShuffleEnabled(true);
        autoRefreshEnabled = true;
        updateControlStates();
        startAutoRefreshTimer();
        if (mediaFiles.length && isGridViewActive) enterFullScreenViewer(currentIndex);
        if (!slideshowPlaying) setSlideshowPlaying(true);
        try {
            if (!document.fullscreenElement) await wrapper.requestFullscreen();
        } catch (err) {
            console.info('Fullscreen was not allowed by the browser:', err);
        }
    } else {
        // Leaving TV mode should return the browser to a normal windowed,
        // paused viewer state.
        setSlideshowPlaying(false);
        video.pause();
        progressBar.style.width = '0%';

        try {
            if (document.fullscreenElement) await document.exitFullscreen();
        } catch (err) {
            console.info('Could not exit fullscreen:', err);
        }

        updateControlStates();
        showUI();
        startWorkerStatusPolling();
    }
    savePreferences();
}

function handleMouseDown(e) {
    if (!controlsEnabled) return;
    if (mediaFailed) return;
    if (!isPhotoActive()) return;
    if (e.button !== 0) return;
    if (zoom !== 1.0 || imageMode === 'original' || panX !== 0 || panY !== 0) {
        isDragging = true; startX = e.clientX; startY = e.clientY; startPanX = panX; startPanY = panY;
    }
}
function handleMouseMove(e) { if (isDragging) { panX = startPanX + e.clientX - startX; panY = startPanY + e.clientY - startY; applyTransform(); } }
function handleMouseUp() { isDragging = false; }

function handleTouchStart(e) {
    swipeStart = null;
    if (!controlsEnabled) return;
    if (mediaFailed) return;
    if (!isPhotoActive()) return;
    if (e.target?.closest?.('button, a, select, input, video')) return;
    resetIdleTimer();
    if (e.touches.length === 2) {
        isPinching = true; isDragging = false;
        const [t1, t2] = e.touches;
        initialDist = Math.max(1, Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY));
        const midX = (t1.clientX + t2.clientX) / 2, midY = (t1.clientY + t2.clientY) / 2;
        // Measure in the stationary viewport, never the already-transformed image.
        const rect = viewport.getBoundingClientRect();
        initialMidX = midX - rect.left - rect.width / 2;
        initialMidY = midY - rect.top - rect.height / 2;
        initialZoom = zoom; initialPanX = panX; initialPanY = panY;
    } else if (e.touches.length === 1 && (zoom !== 1.0 || imageMode === 'original' || panX !== 0 || panY !== 0)) {
        isDragging = true; isPinching = false;
        startX = e.touches[0].clientX; startY = e.touches[0].clientY; startPanX = panX; startPanY = panY;
    } else if (e.touches.length === 1 && imageMode === 'fit' && zoom === 1 && !panX && !panY) {
        swipeStart = {
            x: e.touches[0].clientX, y: e.touches[0].clientY,
            id: e.touches[0].identifier, time: performance.now(), axis: null
        };
    }
}

function handleTouchMove(e) {
    if (!controlsEnabled) return;
    if (mediaFailed) return;
    if (!isPhotoActive()) return;
    if (isPinching && e.touches.length === 2) {
        e.preventDefault();
        const [t1, t2] = e.touches;
        const dist = Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY);
        const factor = dist / initialDist;
        const minZoom = imageMode === 'original' ? 0.1 : 1.0;
        zoom = Math.max(minZoom, Math.min(10.0, initialZoom * factor));
        if (zoom === 1.0 && imageMode !== 'original') { panX = 0; panY = 0; }
        else {
            panX = initialMidX - (initialMidX - initialPanX) * (zoom / initialZoom);
            panY = initialMidY - (initialMidY - initialPanY) * (zoom / initialZoom);
            const midX = (t1.clientX + t2.clientX) / 2, midY = (t1.clientY + t2.clientY) / 2;
            const rect = viewport.getBoundingClientRect();
            panX += (midX - rect.left - rect.width / 2) - initialMidX;
            panY += (midY - rect.top - rect.height / 2) - initialMidY;
        }
        applyTransform();
    } else if (isDragging && e.touches.length === 1) {
        e.preventDefault();
        panX = startPanX + e.touches[0].clientX - startX;
        panY = startPanY + e.touches[0].clientY - startY;
        applyTransform();
    } else if (swipeStart && e.touches.length === 1) {
        const touch = Array.from(e.touches).find(candidate => candidate.identifier === swipeStart.id);
        if (!touch) return;
        const dx = touch.clientX - swipeStart.x, dy = touch.clientY - swipeStart.y;
        if (!swipeStart.axis && Math.max(Math.abs(dx), Math.abs(dy)) >= 10) {
            if (dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.15) swipeStart.axis = 'vertical';
            else if (Math.abs(dx) > Math.abs(dy) * 1.15) swipeStart.axis = 'horizontal';
            else swipeStart.axis = 'undecided';
        } else if (swipeStart.axis === 'undecided') {
            if (dy > 0 && Math.abs(dy) > Math.abs(dx) * 1.15) swipeStart.axis = 'vertical';
            else if (Math.abs(dx) > Math.abs(dy) * 1.15) swipeStart.axis = 'horizontal';
        }
        if (swipeStart.axis === 'vertical') {
            e.preventDefault();
            const offset = Math.max(0, dy);
            const visualOffset = offset * 0.86;
            container.classList.add('dismiss-drag');
            container.style.transform = `translateY(${visualOffset}px) scale(${1 - Math.min(0.04, offset / 5000)})`;
            container.style.opacity = String(Math.max(0.45, 1 - offset / 500));
        }
    }
}
function clearDismissVisual(snapBack = false) {
    container.classList.remove('dismiss-drag');
    container.classList.toggle('dismiss-snapback', snapBack);
    container.style.opacity = '';
    applyTransform();
    if (snapBack) setTimeout(() => container.classList.remove('dismiss-snapback'), 180);
}
function cancelTouchGesture(snapBack = false) {
    const hadDismissDrag = swipeStart?.axis === 'vertical';
    isDragging = false; isPinching = false; swipeStart = null;
    if (hadDismissDrag) clearDismissVisual(snapBack);
}
function handleTouchEnd(e) {
    if (e.touches.length === 0) {
        const start = swipeStart;
        const end = Array.from(e.changedTouches || []).find(touch => touch.identifier === start?.id);
        const eligible = controlsEnabled && !mediaFailed && !isGridViewActive && isPhotoActive() &&
            imageMode === 'fit' && zoom === 1 && !panX && !panY && !isPinching && !isDragging;
        if (start && end && eligible) {
            const dx = end.clientX - start.x, dy = end.clientY - start.y;
            const elapsed = Math.max(16, performance.now() - start.time);
            const viewportHeight = viewport.clientHeight || 600;
            const dismissDistance = Math.min(180, Math.max(100, viewportHeight * 0.22));
            const quickDismiss = elapsed >= 40 && dy >= 60 && dy / elapsed >= 0.75;
            if (start.axis === 'vertical' && dy > 0 && (dy >= dismissDistance || quickDismiss)) {
                cancelTouchGesture();
                renderGridView();
                return;
            }
            if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
                if (dx < 0) nextMedia(); else prevMedia();
                resetIdleTimer();
            }
        }
        cancelTouchGesture(start?.axis === 'vertical');
        return;
    }
    if (e.touches.length === 1 && isPinching) {
        isPinching = false;
        isDragging = true;
        startX = e.touches[0].clientX; startY = e.touches[0].clientY;
        startPanX = panX; startPanY = panY;
    }
}

function toggleSlideshow() { setSlideshowPlaying(!slideshowPlaying); }
function setSlideshowPlaying(value) {
    const next = Boolean(value);
    slideshowPlaying = next;
    syncPlayButton();
    if (mediaFailed) {
        scheduleErrorAdvance();
        return;
    }
    if (slideshowPlaying) {
        if (!isPhotoActive()) video.play().catch(() => {});
        else startSlideshowTimer();
    } else stopSlideshow(false);
}
function stopSlideshow(updateButton = true) {
    slideshowPlaying = false;
    cancelSlideshowTimer();
    if (!isPhotoActive()) video.pause();
    progressBar.style.width = '0%';
    if (updateButton) syncPlayButton();
}

function cancelSlideshowTimer() {
    if (slideshowTimer) {
        clearTimeout(slideshowTimer);
        slideshowTimer = null;
    }
    if (slideshowAnimationFrame) {
        cancelAnimationFrame(slideshowAnimationFrame);
        slideshowAnimationFrame = null;
    }
}

function startSlideshowTimer() {
    if (mediaFailed) { scheduleErrorAdvance(); return; }
    cancelSlideshowTimer();
    if (!imageReady || mediaFailed || isGridViewActive || !photoInfoPanel.hidden) return;
    slideProgress = 0;
    progressBar.style.width = '0%';

    const duration = slideshowInterval * 1000;
    slideshowStartedAt = performance.now();

    const tick = (now) => {
        if (!slideshowPlaying || !isPhotoActive()) {
            slideshowAnimationFrame = null;
            return;
        }

        const elapsed = now - slideshowStartedAt;
        const percent = Math.min(100, (elapsed / duration) * 100);
        slideProgress = percent;
        progressBar.style.width = `${percent}%`;

        if (elapsed >= duration) {
            slideshowAnimationFrame = null;
            nextSlideshowMedia();
        } else {
            slideshowAnimationFrame = requestAnimationFrame(tick);
        }
    };

    slideshowAnimationFrame = requestAnimationFrame(tick);
}

function handleFullscreenChange() {
    updateFullscreenButton();
    if (!document.fullscreenElement && tvModeEnabled) {
        tvModeEnabled = false;
        stopSlideshow();
        video.pause();
        video.controls = controlsEnabled;
        updateControlStates();
        showUI();
        startWorkerStatusPolling();
        savePreferences();
    }
}

function updateFullscreenButton() {
    const label = btnFullscreen.querySelector('.button-label');
    const isFullscreen = Boolean(document.fullscreenElement);
    if (label) label.textContent = isFullscreen ? 'Exit Full' : 'Full';
    btnFullscreen.setAttribute('aria-pressed', String(isFullscreen));
    btnFullscreen.title = isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen';
}

async function toggleFullscreen() {
    try {
        if (!document.fullscreenElement) await wrapper.requestFullscreen();
        else await document.exitFullscreen();
    } catch (err) {
        console.log('Fullscreen blocked:', err);
    }
}

function showUI() {
    if (!controlsEnabled) return;
    if (isGridViewActive) return;
    uiVisible = true;
    $('overlay-header').classList.remove('ui-hidden');
    progressContainer.classList.remove('ui-hidden');
    navLeft.classList.remove('ui-hidden'); navRight.classList.remove('ui-hidden');
    helpHint.classList.remove('ui-hidden');
    document.body.classList.remove('cursor-hidden');
    resetIdleTimer();
}
function hideUI() {
    if ($('about-dialog')?.open) return;
    if (isGridViewActive || isDragging || isPinching || mediaFailed || !photoInfoPanel.hidden || !viewerOptionsMenu.hidden) return;
    if (document.activeElement?.matches?.(':focus-visible') &&
        document.activeElement?.closest?.('#overlay-header, .nav-arrow')) return;
    uiVisible = false;
    $('overlay-header').classList.add('ui-hidden');
    progressContainer.classList.add('ui-hidden');
    navLeft.classList.add('ui-hidden'); navRight.classList.add('ui-hidden');
    helpHint.classList.add('ui-hidden');
    document.body.classList.add('cursor-hidden');
}
function resetIdleTimer() {
    if ($('about-dialog')?.open) return;
    if (!controlsEnabled) return;
    if (idleTimer) clearTimeout(idleTimer);
    if (isGridViewActive) return;
    if (!uiVisible) {
        uiVisible = true;
        $('overlay-header').classList.remove('ui-hidden');
        progressContainer.classList.remove('ui-hidden');
        navLeft.classList.remove('ui-hidden'); navRight.classList.remove('ui-hidden');
        helpHint.classList.remove('ui-hidden');
        document.body.classList.remove('cursor-hidden');
    }
    if (!photoInfoPanel.hidden || !viewerOptionsMenu.hidden) return;
    idleTimer = setTimeout(hideUI, tvModeEnabled ? 1800 : 3000);
}

function escapeHtml(value) {
    return value.replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[char]);
}
