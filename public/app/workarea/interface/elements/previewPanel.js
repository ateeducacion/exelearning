/**
 * PreviewPanelManager
 * Manages the preview panel (slide-out and pinned modes)
 * with auto-refresh capability when content changes.
 */

import {
    PREVIEW_TRANSPORTS,
    PREVIEW_TRUST_STATES,
    createPreviewContentPolicy,
    createReportingPreviewContentPolicy,
    disableActivePreviewContent,
    enableActivePreviewContent,
    getActivePreviewTrustState,
    invalidateActivePreviewAuthorization,
    isActivePreviewContentEnabled,
    resolvePreviewTransport,
    shouldRevokeOnYdocUpdate,
} from '../../../utils/previewContentPolicy.js';
import {
    EMBEDDED_PREVIEW_SANDBOX,
    EmbeddedPreviewSnapshot,
    selfHostedPreviewSnapshotConfig,
} from './preview/EmbeddedPreviewSnapshot.js';
import { cancelPreviewDocument, loadPreviewDocument } from './preview/previewDocument.js';
import { ElectronPreviewSnapshot } from './preview/ElectronPreviewSnapshot.js';
import {
    addExternalMediaChild,
    externalMediaHostStrings,
    fetchExternalMediaChild,
    isHtmlEntry,
    loadExternalMediaHost,
} from './preview/previewExternalMedia.js';

// Use global AppLogger for debug-controlled logging
const Logger = window.AppLogger || console;

// MIME types for the browser preview's data and blob URLs.
const DATA_URI_MIME_TYPES = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml',
    webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
    woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
    eot: 'application/vnd.ms-fontobject', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript',
    html: 'text/html', htm: 'text/html', glb: 'model/gltf-binary', stl: 'model/stl',
    mp3: 'audio/mpeg', mp4: 'video/mp4', m4v: 'video/mp4', m4a: 'audio/mp4', webm: 'video/webm',
    ogg: 'audio/ogg', oga: 'audio/ogg', ogv: 'video/ogg', wav: 'audio/wav', vtt: 'text/vtt',
};

// Keep large assets out of Base64 strings. Opaque frames receive native Blobs instead.
const INLINE_MEDIA_MAX_BYTES = 25 * 1024 * 1024;

// A data: page and a blob: viewer cannot resolve relative paths to installed resources.
function installedResource(path) {
    const base = (window.eXeLearning?.app?.getBasePath?.() || '') + '/';
    return new URL(base + path, window.location.origin).href;
}

function isCustomTheme(theme) {
    return Boolean(theme && (theme.isUserTheme || theme.type !== 'base'));
}

export default class PreviewPanelManager {
    /** Timeout for Service Worker status check (ms) */
    static SW_STATUS_TIMEOUT = 2000;

    constructor() {
        // DOM Elements - Slide-out panel
        this.panel = document.getElementById('previewsidenav');
        this.overlay = document.getElementById('preview-sidenav-overlay');
        this.closeButton = document.getElementById('previewsidenavclose');
        this.extractButton = document.getElementById('preview-extract-button');
        this.pinButton = document.getElementById('preview-pin-button');
        this.refreshButton = document.getElementById('preview-refresh-button');
        this.mobileButton = document.getElementById('preview-mobile-button');
        this.activeContentButton = document.getElementById('preview-active-content-button');
        this.iframe = document.getElementById('preview-iframe');

        // DOM Elements - Pinned mode
        this.pinnedContainer = document.getElementById('preview-pinned-container');
        this.pinnedIframe = document.getElementById('preview-pinned-iframe');
        this.pinnedExtractButton = document.getElementById('preview-pinned-extract-button');
        this.unpinButton = document.getElementById('preview-unpin-button');
        this.pinnedRefreshButton = document.getElementById('preview-pinned-refresh-button');
        this.pinnedMobileButton = document.getElementById('preview-pinned-mobile-button');
        this.pinnedActiveContentButton = document.getElementById('preview-pinned-active-content-button');

        // The template's own sandbox for the same-origin (SW/inlined) preview, restored when an
        // opaque transport is left. Removing the attribute instead would hand the filtered
        // preview powers the template withholds (top navigation, for one).
        this._defaultSandbox = this.iframe?.getAttribute('sandbox') ?? null;
        this._defaultPinnedSandbox = this.pinnedIframe?.getAttribute('sandbox') ?? null;

        // State
        this.isOpen = false;
        this.isPinned = false;
        this.isLoading = false;
        this.isMobileViewport = this._readStoredViewport() === 'mobile';
        this.autoRefreshEnabled = true;
        this.refreshDebounceTimer = null;
        this.refreshDebounceDelay = 500; // 500ms debounce for responsive updates

        // Store unsubscribe function for Yjs observers
        this._unsubscribeStructure = null;
        this._onYdocUpdate = null;

        // Inlined preview state: the generated file map the parent navigates and
        // opens documents from, and whether the current inlined document is the OPAQUE
        // snapshot (sandboxed without allow-same-origin) or the same-origin fallback.
        this._inlinedTabs = new Map();
        this._inlinedFiles = null;
        this._inlinedCurrentPage = null;
        this._inlinedOpaque = false;

        // Popup window tracking
        this._popupWindow = null;
        this._popupMonitorTimer = null;
        this._recoveryChannel = null;
        this._activeContentReport = null;
        this._isolationGeneration = 0;
        this._embeddedPreviewSnapshot = null;
        this._selfHostedPreviewSnapshot = null;
        this._electronPreviewSnapshot = null;

        // External media in the opaque preview: the child bundle's source, read once, and
        // the host's attachment to the frame the opaque preview is showing in.
        this._mediaChildSource = null;
        this._mediaHost = null;
    }

    /**
     * Initialize the preview panel
     */
    init() {
        this.bindEvents();
        this.applyViewport();
        this.subscribeToChanges();
        this.resetToDefaultState();
        this._setupVisibilityHandler();
        this._setupBroadcastChannelListener();
        this._setupServiceWorkerListener();
        Logger.log('[PreviewPanel] Initialized');
    }

    /**
     * Reset preview state to default (closed + unpinned)
     * This is used on app startup and project open.
     */
    resetToDefaultState() {
        this.isPinned = false;
        this.isOpen = false;
        this.panel?.classList.remove('active');
        this.overlay?.classList.remove('active');

        // Clean up popup tracking
        this._popupWindow = null;
        this._clearPopupMonitor();

        const workarea = document.getElementById('workarea');
        workarea?.setAttribute('data-preview-pinned', 'false');
        disableActivePreviewContent(this._projectId());
        this._updateActiveContentIndicator(null);
        this._endOpaquePreview();
    }

    /** sessionStorage key used to persist the viewport choice for the session */
    static VIEWPORT_STORAGE_KEY = 'exe-preview-viewport';

    /**
     * Read the stored viewport preference for the session.
     * @returns {string|null} 'mobile', 'desktop', or null when unavailable
     */
    _readStoredViewport() {
        try {
            return window.sessionStorage?.getItem(PreviewPanelManager.VIEWPORT_STORAGE_KEY) ?? null;
        } catch {
            return null;
        }
    }

    /**
     * Toggle the preview iframe between desktop (full width) and mobile
     * (phone-sized, centered) viewports. The choice persists for the session.
     */
    toggleViewport() {
        this.isMobileViewport = !this.isMobileViewport;
        try {
            window.sessionStorage?.setItem(
                PreviewPanelManager.VIEWPORT_STORAGE_KEY,
                this.isMobileViewport ? 'mobile' : 'desktop',
            );
        } catch {
            // sessionStorage may be unavailable (private mode); ignore.
        }
        this.applyViewport();
    }

    /**
     * Apply the current viewport state to the preview bodies and toolbar
     * buttons in both slide-out and pinned modes.
     */
    applyViewport() {
        const bodies = [
            this.iframe?.closest('.preview-panel-body'),
            this.pinnedIframe?.closest('.preview-pinned-body'),
        ];
        for (const body of bodies) {
            body?.classList.toggle('preview-mobile-viewport', this.isMobileViewport);
        }

        const buttons = [this.mobileButton, this.pinnedMobileButton];
        for (const button of buttons) {
            button?.setAttribute('aria-pressed', this.isMobileViewport ? 'true' : 'false');
            button?.classList.toggle('is-active', this.isMobileViewport);
        }
    }

    /**
     * Setup visibility change handler for tab switch recovery
     * When the tab becomes visible after being hidden, the Service Worker
     * may have lost its in-memory content (SW can be terminated by browser).
     * This handler detects visibility changes and recovers the preview.
     */
    _setupVisibilityHandler() {
        if (typeof document === 'undefined') return;

        this._visibilityChangeHandler = async () => {
            if (document.visibilityState === 'visible') {
                Logger.log('[PreviewPanel] Tab became visible, checking preview state...');
                await this._checkAndRecoverPreview();
            }
        };

        document.addEventListener('visibilitychange', this._visibilityChangeHandler);
        Logger.log('[PreviewPanel] Visibility handler installed');
    }

    /**
     * Setup BroadcastChannel listener for popup recovery.
     * The popup's PREVIEW_REFRESH_SCRIPT relays CONTENT_NEEDED from the SW
     * as PREVIEW_CONTENT_LOST via BroadcastChannel. This listener picks it up
     * and triggers a content refresh so the popup can recover.
     */
    _setupBroadcastChannelListener() {
        if (typeof BroadcastChannel === 'undefined') return;

        this._recoveryChannel = new BroadcastChannel('exe-preview-recovery');
        this._recoveryChannel.onmessage = (event) => {
            if (event.data?.type === 'PREVIEW_CONTENT_LOST') {
                Logger.log('[PreviewPanel] Popup reported content lost, refreshing SW content...');
                this.refreshWithServiceWorker().catch((err) => {
                    Logger.error('[PreviewPanel] Failed to recover popup content:', err);
                });
            }
        };
        Logger.log('[PreviewPanel] BroadcastChannel listener installed');
    }

    /**
     * Listen for CONTENT_NEEDED messages directly from the Service Worker.
     * SW client.postMessage() arrives on navigator.serviceWorker, NOT window.
     * This ensures the main window can respond to SW recovery requests
     * even when no preview iframe or popup has the relay script loaded.
     */
    _setupServiceWorkerListener() {
        if (typeof navigator === 'undefined' || !navigator.serviceWorker?.addEventListener) return;

        this._swMessageHandler = (event) => {
            if (event.data?.type === 'CONTENT_NEEDED' && this._isPreviewVisible()) {
                Logger.log('[PreviewPanel] SW requested content refresh (direct):', event.data.reason);
                // Debounce to avoid multiple refreshes
                if (this._swContentNeededTimer) {
                    clearTimeout(this._swContentNeededTimer);
                }
                this._swContentNeededTimer = setTimeout(() => {
                    this._swContentNeededTimer = null;
                    this.refreshWithServiceWorker().catch((err) => {
                        Logger.error('[PreviewPanel] Failed to resend content to SW:', err);
                    });
                }, 100);
            }
        };

        navigator.serviceWorker.addEventListener('message', this._swMessageHandler);
        Logger.log('[PreviewPanel] Service Worker message listener installed');
    }

    /**
     * Start polling to detect when popup window closes.
     * When closed, clean up the reference and stop polling.
     */
    _setupPopupMonitor() {
        this._clearPopupMonitor();
        this._popupMonitorTimer = setInterval(() => {
            if (!this._isPopupOpen()) {
                Logger.log('[PreviewPanel] Popup window closed');
                this._popupWindow = null;
                this._clearPopupMonitor();
            }
        }, 2000);
    }

    /**
     * Clear popup monitor interval
     */
    _clearPopupMonitor() {
        if (this._popupMonitorTimer) {
            clearInterval(this._popupMonitorTimer);
            this._popupMonitorTimer = null;
        }
    }

    /**
     * Check if preview is currently visible (open, pinned, or popup open)
     * @returns {boolean}
     */
    _isPreviewVisible() {
        return this.isOpen || this.isPinned || this._isPopupOpen();
    }

    /**
     * Check if a popup preview window is currently open
     * @returns {boolean}
     */
    _isPopupOpen() {
        return this._popupWindow != null && !this._popupWindow.closed;
    }

    /**
     * Check if preview needs recovery and recover it if needed
     * Called when tab becomes visible after being hidden
     */
    async _checkAndRecoverPreview() {
        if (!this._isPreviewVisible()) {
            Logger.log('[PreviewPanel] Preview not open, skipping recovery');
            return;
        }

        // Check if Service Worker has content
        const hasContent = await this._checkServiceWorkerContent();
        if (hasContent) {
            Logger.log('[PreviewPanel] Service Worker has content, no recovery needed');
            return;
        }

        Logger.log('[PreviewPanel] Service Worker lost content, recovering preview...');
        await this.refresh();
    }

    /**
     * Check if Service Worker has content loaded
     * @returns {Promise<boolean>} True if SW has content
     */
    async _checkServiceWorkerContent() {
        try {
            const sw = eXeLearning?.app?.getPreviewServiceWorker?.();
            if (!sw) {
                Logger.log('[PreviewPanel] No Service Worker available');
                return false;
            }
            return await this._querySWStatus(sw);
        } catch (error) {
            Logger.error('[PreviewPanel] Error checking SW content:', error);
            return false;
        }
    }

    /**
     * Query Service Worker for content status via MessageChannel
     * @param {ServiceWorker} sw - The Service Worker to query
     * @returns {Promise<boolean>} True if SW has content loaded
     */
    _querySWStatus(sw) {
        return new Promise((resolve) => {
            const channel = new MessageChannel();
            const timeout = setTimeout(() => {
                Logger.log('[PreviewPanel] SW status check timed out');
                resolve(false);
            }, PreviewPanelManager.SW_STATUS_TIMEOUT);

            channel.port1.onmessage = (event) => {
                clearTimeout(timeout);
                const { ready, fileCount } = event.data || {};
                Logger.log(`[PreviewPanel] SW status: ready=${ready}, fileCount=${fileCount}`);
                resolve(ready && fileCount > 0);
            };

            sw.postMessage({ type: 'GET_STATUS' }, [channel.port2]);
        });
    }

    /**
     * Bind DOM events
     */
    bindEvents() {
        // Slide-out panel events
        this.closeButton?.addEventListener('click', () => this.close());
        this.overlay?.addEventListener('click', () => this.close());
        this.extractButton?.addEventListener('click', () => this.extractToNewTab());
        this.pinButton?.addEventListener('click', () => this.pin());
        this.refreshButton?.addEventListener('click', () => this.refresh());
        this.mobileButton?.addEventListener('click', () => this.toggleViewport());
        this.activeContentButton?.addEventListener('click', () => this._showActiveContentDialog());

        // Keyboard on close button
        this.closeButton?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                this.close();
            }
        });

        // Pinned mode events
        this.pinnedExtractButton?.addEventListener('click', () => this.extractToNewTab());
        this.unpinButton?.addEventListener('click', () => this.unpin());
        this.pinnedRefreshButton?.addEventListener('click', () => this.refresh());
        this.pinnedMobileButton?.addEventListener('click', () => this.toggleViewport());
        this.pinnedActiveContentButton?.addEventListener('click', () => this._showActiveContentDialog());

        // Keyboard shortcuts
        document.addEventListener('keydown', (e) => {
            // Escape to close panel (not pinned)
            if (e.key === 'Escape' && this.isOpen && !this.isPinned) {
                this.close();
            }
            // Ctrl+Shift+P to toggle preview
            if (e.ctrlKey && e.shiftKey && e.key === 'P') {
                e.preventDefault();
                this.toggle();
            }
        });

        this._previewMessage = async (event, tab) => {
            if (event.data === 'exe-preview-tab-ready' && event.origin === location.origin) {
                const files = this._inlinedTabs.get(event.source);
                if (files) this._mountInlinedTab(event.source, files);
                return;
            }
            const fromPreviewIframe = tab
                ? event.source && event.origin === 'null' && event.source === tab.frame.contentWindow
                : this._isPreviewIframeSource(event.source);
            if (tab && (!fromPreviewIframe || !['exe-blob-navigate', 'exe-blob-open-document', 'exe-download-elpx'].includes(event.data?.type))) {
                return;
            }
            const files = tab?.files ?? this._inlinedFiles;

            if (fromPreviewIframe && (tab || this._inlinedOpaque)) {
                if (event.origin !== 'null') return;
                const host = tab ? tab.frame.ownerDocument.defaultView : window;
                const opensFile = event.data?.type === 'exe-blob-open-document' || event.data?.type === 'exe-download-elpx';
                if (opensFile && !host?.navigator.userActivation?.isActive) return;
            }

            // Handle ELPX download requests from preview iframe (download-source-file iDevice)
            if (event.data?.type === 'exe-download-elpx' && fromPreviewIframe) {
                Logger.log('[PreviewPanel] Received exe-download-elpx request');
                try {
                    const project = eXeLearning?.app?.project;
                    if (project?.exportToElpxViaYjs) {
                        await project.exportToElpxViaYjs({ saveAs: true });
                    } else {
                        Logger.error('[PreviewPanel] exportToElpxViaYjs not available');
                        alert(_('ELPX export not available. Please save your project first.'));
                    }
                } catch (err) {
                    Logger.error('[PreviewPanel] ELPX export failed:', err);
                    alert(_('Error generating ELPX file:') + ' ' + err.message);
                }
                return;
            }



            // Handle document open requests from the inlined preview iframe
            if (
                event.data?.type === 'exe-blob-open-document' &&
                fromPreviewIframe &&
                files &&
                typeof event.data.href === 'string'
            ) {
                const href = event.data.href;
                const currentDir =
                    typeof event.data.currentPage === 'string' && event.data.currentPage.includes('/')
                        ? event.data.currentPage.substring(0, event.data.currentPage.lastIndexOf('/') + 1)
                        : '';
                let targetPath = currentDir ? this._resolveRelativePath(currentDir + href) : href;
                Logger.log(`[PreviewPanel] Inlined preview document open: ${href} → ${targetPath}`);

                const fileContent = this._findFileContent(files, targetPath);
                if (fileContent) {
                    const bytes = fileContent instanceof Blob ? fileContent : fileContent instanceof ArrayBuffer
                        ? new Uint8Array(fileContent)
                        : fileContent instanceof Uint8Array
                            ? fileContent
                            : new TextEncoder().encode(fileContent);
                    const ext = targetPath.split('.').pop()?.toLowerCase() || '';
                    // The blob is minted in the EDITOR's origin and opened top-level, so a
                    // scriptable type (HTML/XHTML/SVG/XML) here would run author code with the
                    // editor's authority — and in the opaque preview the author's own script can
                    // forge this message. Only inert types get a viewable MIME type; everything
                    // else is served as octet-stream, which downloads instead of rendering.
                    const mimeMap = {
                        pdf: 'application/pdf', doc: 'application/msword',
                        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                        xls: 'application/vnd.ms-excel',
                        xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                        ppt: 'application/vnd.ms-powerpoint',
                        pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
                        odt: 'application/vnd.oasis.opendocument.text',
                        ods: 'application/vnd.oasis.opendocument.spreadsheet',
                        odp: 'application/vnd.oasis.opendocument.presentation',
                        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
                        gif: 'image/gif', webp: 'image/webp',
                        avif: 'image/avif', ico: 'image/x-icon',
                        mp3: 'audio/mpeg', mp4: 'video/mp4', webm: 'video/webm',
                        ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4',
                        zip: 'application/zip', rar: 'application/x-rar-compressed',
                    };
                    const mime = mimeMap[ext] || 'application/octet-stream';
                    const blob = bytes instanceof Blob ? bytes.slice(0, bytes.size, mime) : new Blob([bytes], { type: mime });
                    if (ext === 'pdf') {
                        // PDF: render with PDF.js in a new tab.
                        // Chrome blocks PDFium for ALL SW-served and blob: PDF content.
                        // PDF.js parses the PDF and renders each page to <canvas>, bypassing restrictions.
                        const pdfBlobUrl = URL.createObjectURL(blob);
                        const rawName = targetPath.split('/').pop() || 'document.pdf';
                        const fileName = rawName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
                        const bp = installedResource('');
                        const wrapperHtml = '<!DOCTYPE html><html><head><meta charset="utf-8">' +
                            '<title>' + fileName + '</title>' +
                            '<style>' +
                            '*{margin:0;padding:0;box-sizing:border-box}' +
                            'body{background:#474747}' +
                            '#tb{position:sticky;top:0;z-index:10;display:flex;align-items:center;gap:4px;' +
                            'padding:4px 8px;background:#323232;color:#d1d1d1;font:13px/1.4 system-ui;' +
                            'box-shadow:0 1px 4px rgba(0,0,0,.5);user-select:none}' +
                            '#tb button{background:none;border:1px solid #555;color:#d1d1d1;' +
                            'padding:2px 8px;border-radius:3px;cursor:pointer;font:inherit;line-height:1.2}' +
                            '#tb button:hover{background:#444;border-color:#777}' +
                            '#tb .sp{width:1px;height:20px;background:#555;margin:0 2px}' +
                            '#pages{display:flex;flex-direction:column;align-items:center;padding:16px 0;gap:8px}' +
                            'canvas{display:block;box-shadow:0 2px 8px rgba(0,0,0,0.4)}' +
                            '#loading{color:#ccc;font-family:system-ui;text-align:center;padding:2rem;font-size:1.1rem}' +
                            '#error{color:#ff6b6b;font-family:system-ui;text-align:center;padding:2rem;display:none}' +
                            '</style></head><body>' +
                            '<div id="tb" style="display:none">' +
                            '<button id="prev" title="Previous">\u25C0</button>' +
                            '<span><span id="pn">1</span> / <span id="pc">-</span></span>' +
                            '<button id="next" title="Next">\u25B6</button>' +
                            '<span class="sp"></span>' +
                            '<button id="zo" title="Zoom out">\u2212</button>' +
                            '<span id="zl">100%</span>' +
                            '<button id="zi" title="Zoom in">+</button>' +
                            '<button id="fw" title="Fit width">\u2194</button>' +
                            '<span class="sp"></span>' +
                            '<button id="dl" title="Download">\u2913</button>' +
                            '</div>' +
                            '<div id="loading">Loading PDF\u2026</div>' +
                            '<div id="pages"></div>' +
                            '<div id="error"></div>' +
                            '<script type="module">' +
                            'try{' +
                            'var m=await import("' + bp + 'libs/pdfjs/pdf.min.js");' +
                            'm.GlobalWorkerOptions.workerSrc="' + bp + 'libs/pdfjs/pdf.worker.min.js";' +
                            'var pdf=await m.getDocument({ url: "' + pdfBlobUrl + '" }).promise;' +
                            'document.getElementById("loading").style.display="none";' +
                            'var tb=document.getElementById("tb");tb.style.display="flex";' +
                            'document.getElementById("pc").textContent=pdf.numPages;' +
                            'var fp=await pdf.getPage(1);var uv=fp.getViewport({scale:1});' +
                            'var isc=Math.min((window.innerWidth-32)/uv.width,2);var sc=isc;' +
                            'var pgs=document.getElementById("pages");var cs=[];' +
                            'async function render(s){sc=s;' +
                            'document.getElementById("zl").textContent=Math.round(s/isc*100)+"%";' +
                            'var scrollRatio=0;if(cs.length){' +
                            'var st=document.documentElement.scrollTop||document.body.scrollTop;' +
                            'var sh=document.documentElement.scrollHeight-window.innerHeight;' +
                            'if(sh>0)scrollRatio=st/sh;}' +
                            'pgs.innerHTML="";cs=[];' +
                            'for(var i=1;i<=pdf.numPages;i++){var pg=await pdf.getPage(i);' +
                            'var vp=pg.getViewport({scale:s});' +
                            'var c=document.createElement("canvas");c.width=vp.width;c.height=vp.height;' +
                            'pgs.appendChild(c);cs.push(c);' +
                            'await pg.render({canvasContext:c.getContext("2d"),viewport:vp}).promise;}' +
                            'var newSh=document.documentElement.scrollHeight-window.innerHeight;' +
                            'if(newSh>0)window.scrollTo(0,scrollRatio*newSh);}' +
                            'await render(sc);' +
                            'window.addEventListener("scroll",function(){var th=tb.offsetHeight+10;' +
                            'for(var i=0;i<cs.length;i++){if(cs[i].getBoundingClientRect().bottom>th){' +
                            'document.getElementById("pn").textContent=i+1;break;}}});' +
                            'document.getElementById("prev").onclick=function(){' +
                            'var n=+document.getElementById("pn").textContent;' +
                            'if(n>1&&cs[n-2])cs[n-2].scrollIntoView({behavior:"smooth"})};' +
                            'document.getElementById("next").onclick=function(){' +
                            'var n=+document.getElementById("pn").textContent;' +
                            'if(n<pdf.numPages&&cs[n])cs[n].scrollIntoView({behavior:"smooth"})};' +
                            'document.getElementById("zi").onclick=function(){render(sc*1.25)};' +
                            'document.getElementById("zo").onclick=function(){render(sc/1.25)};' +
                            'document.getElementById("fw").onclick=function(){' +
                            'render(Math.min((window.innerWidth-32)/uv.width,2))};' +
                            'document.getElementById("dl").onclick=async function(){' +
                            'var d=await pdf.getData();var b=new Blob([d],{type:"application/pdf"});' +
                            'var u=URL.createObjectURL(b);var a=document.createElement("a");' +
                            'a.href=u;a.download=document.title;a.click();' +
                            'setTimeout(function(){URL.revokeObjectURL(u)},60000)};' +
                            '}catch(e){' +
                            'document.getElementById("loading").style.display="none";' +
                            'var el=document.getElementById("error");' +
                            'el.style.display="block";' +
                            'el.textContent="Error loading PDF: "+e.message;' +
                            '}' +
                            '</script></body></html>';
                        const wrapperBlob = new Blob([wrapperHtml], { type: 'text/html' });
                        const wrapperUrl = URL.createObjectURL(wrapperBlob);
                        window.open(wrapperUrl, '_blank', 'noopener,noreferrer');
                        setTimeout(() => {
                            URL.revokeObjectURL(wrapperUrl);
                            URL.revokeObjectURL(pdfBlobUrl);
                        }, 60000);
                    } else {
                        const blobUrl = URL.createObjectURL(blob);
                        window.open(blobUrl, '_blank', 'noopener,noreferrer');
                        // Clean up after a delay to allow the browser to open the URL
                        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
                    }
                } else {
                    Logger.warn(`[PreviewPanel] Document not found in files: ${targetPath}`);
                }
                return;
            }

            // Handle page navigation requests from the inlined preview iframe
            if (
                event.data?.type === 'exe-blob-navigate' &&
                fromPreviewIframe &&
                files &&
                typeof event.data.href === 'string'
            ) {
                const href = event.data.href;
                const currentDir =
                    typeof event.data.currentPage === 'string' && event.data.currentPage.includes('/')
                        ? event.data.currentPage.substring(0, event.data.currentPage.lastIndexOf('/') + 1)
                        : '';
                // Resolve relative path against current page directory
                const targetPage = this._resolveRelativePath(currentDir + href.split(/[?#]/, 1)[0]);
                Logger.log(`[PreviewPanel] Inlined preview navigation: ${href} → ${targetPage}`);
                this._loadInlinedPage(targetPage, tab);
                return;
            }

            // Handle CONTENT_NEEDED requests from Service Worker
            // This happens when the SW terminates and restarts without content
            if (event.data?.type === 'CONTENT_NEEDED') {
                Logger.log('[PreviewPanel] Service Worker requested content refresh:', event.data.reason);
                if (this._isPreviewVisible()) {
                    // Debounce to avoid multiple refreshes from multiple requests
                    if (this._contentNeededRefreshTimer) {
                        clearTimeout(this._contentNeededRefreshTimer);
                    }
                    this._contentNeededRefreshTimer = setTimeout(() => {
                        this._contentNeededRefreshTimer = null;
                        if (this._isPreviewVisible()) this.refresh();
                    }, 100);
                }
                return;
            }
        };
        window.addEventListener('message', this._previewMessage);
    }

    /**
     * Subscribe to Yjs changes for auto-refresh
     * Uses both structure changes and ydoc.on('update') to capture ALL changes
     * including text edits in iDevices, titles, and collaborative updates
     */
    subscribeToChanges() {
        // Idempotent: init() calls this before a project may be loaded (the
        // interface is built before the Yjs bridge is ready), so it returns
        // early then. open()/refresh() call it again once the project exists.
        // Guard against double-subscription on those later calls.
        if (this._onYdocUpdate) return;

        const project = eXeLearning?.app?.project;
        if (!project?._yjsEnabled || !project._yjsBridge) {
            Logger.log('[PreviewPanel] Yjs not enabled, auto-refresh disabled');
            return;
        }

        const bridge = project._yjsBridge;
        const documentManager = bridge.documentManager;

        // 1. Subscribe to structure changes (pages, blocks, components add/remove)
        this._unsubscribeStructure = bridge.onStructureChange(() => {
            if (this._isPreviewVisible()) {
                this.scheduleRefresh();
            }
        });

        // 2. Subscribe to ALL document changes (captures text edits, title changes, etc.)
        // This is essential for detecting content changes within iDevices
        if (documentManager?.ydoc) {
            this._onYdocUpdate = (update, origin, _doc, transaction) => {
                // Skip system-originated updates (initial sync, etc.)
                if (origin === 'system' || origin === 'initial') return;

                // Revocation (ADR-9999-01): a positively identified LOCAL edit keeps the
                // active-content grant — the person who enabled is the one
                // editing. Anything else (remote collaborator, import, unknown
                // origin) revokes it, and any live opaque snapshot session is
                // disposed on the way out.
                if (shouldRevokeOnYdocUpdate(origin, documentManager, transaction)) {
                    if (this._previewTransport() === PREVIEW_TRANSPORTS.BROWSER_OPAQUE) {
                        this._endOpaquePreview();
                    } else if (isActivePreviewContentEnabled(this._projectId())) {
                        invalidateActivePreviewAuthorization(this._projectId());
                        this._updateActiveContentIndicator(this._activeContentReport);
                        this._endOpaquePreview();
                    } else {
                        // A collaborator may replace the content while the consent dialog is open.
                        this._isolationGeneration++;
                    }
                }

                if (this._isPreviewVisible()) this.scheduleRefresh();
            };
            documentManager.ydoc.on('update', this._onYdocUpdate);
            Logger.log('[PreviewPanel] Subscribed to Yjs document updates');
        }

        Logger.log('[PreviewPanel] Subscribed to Yjs changes (structure + content)');
    }

    /**
     * Schedule a debounced refresh
     */
    scheduleRefresh() {
        if (!this.autoRefreshEnabled) return;

        if (this.refreshDebounceTimer) {
            clearTimeout(this.refreshDebounceTimer);
        }

        this.refreshDebounceTimer = setTimeout(() => {
            if (this._isPreviewVisible()) this.refresh();
        }, this.refreshDebounceDelay);
    }

    /**
     * Toggle the preview panel (open/close)
     */
    async toggle() {
        if (this.isPinned) {
            // If pinned, unpin first
            this.unpin();
        } else if (this.isOpen) {
            this.close();
        } else {
            await this.open();
        }
    }

    /**
     * Open the preview panel
     */
    async open() {
        if (this.isPinned) return; // Already showing in pinned mode

        // Check for open idevice first
        if (eXeLearning?.app?.project?.checkOpenIdevice()) {
            return;
        }

        this.isOpen = true;
        this.panel?.classList.add('active');
        this.overlay?.classList.add('active');

        // Generate and load preview
        await this.refresh();

        Logger.log('[PreviewPanel] Panel opened');
    }

    /**
     * Close the preview panel
     */
    close() {
        if (this.isPinned) return; // Can't close when pinned

        this.isOpen = false;
        this.panel?.classList.remove('active');
        this.overlay?.classList.remove('active');
        // Stop the document without invalidating the URL of an extracted tab.
        this._isolationGeneration++;
        this._clearOpaqueSandbox();

        Logger.log('[PreviewPanel] Panel closed');
    }

    /**
     * Pin the preview to the layout (3-panel mode)
     */
    async pin() {
        if (this.isPinned) return;

        // Close slide-out panel first
        this.panel?.classList.remove('active');
        this.overlay?.classList.remove('active');

        // Enable pinned mode
        this.isPinned = true;
        this.isOpen = true;

        const workarea = document.getElementById('workarea');
        workarea?.setAttribute('data-preview-pinned', 'true');

        if (!this._moveOpaquePreview(this.iframe, this.pinnedIframe)) await this.refresh();

        Logger.log('[PreviewPanel] Preview pinned to layout');
    }

    /**
     * Unpin the preview (back to slide-out mode)
     */
    unpin() {
        if (!this.isPinned) return;

        this.isPinned = false;

        const workarea = document.getElementById('workarea');
        workarea?.setAttribute('data-preview-pinned', 'false');

        // Open slide-out panel with current content
        this.isOpen = true;
        this.panel?.classList.add('active');
        this.overlay?.classList.add('active');

        if (!this._moveOpaquePreview(this.pinnedIframe, this.iframe)) this.refresh();

        Logger.log('[PreviewPanel] Preview unpinned');
    }

    // Pinning only changes the frame. Reuse the current snapshot.
    _moveOpaquePreview(from, to) {
        if (!from || !to || this.isLoading || !this._stillIsolating()) return false;
        if (this._inlinedOpaque && this._inlinedFiles) {
            cancelPreviewDocument(from);
            from.src = 'about:blank';
            from.removeAttribute('srcdoc');
            to.setAttribute('sandbox', EMBEDDED_PREVIEW_SANDBOX);
            if (window.exeExternalMediaHost) this._attachMediaHost(window.exeExternalMediaHost);
            this._loadInlinedPage('index.html');
            return true;
        }
        const snapshot = this._embeddedPreviewSnapshot || this._electronPreviewSnapshot || this._selfHostedPreviewSnapshot;
        if (!snapshot?.previewUrl || from.src !== snapshot.previewUrl) return false;
        from.src = 'about:blank';
        snapshot.applySandbox(to);
        to.removeAttribute('srcdoc');
        if (window.exeExternalMediaHost) this._attachMediaHost(window.exeExternalMediaHost);
        to.src = snapshot.previewUrl;
        return true;
    }

    /**
     * Check if Service Worker-based preview is available
     * @returns {boolean} True if SW preview is available
     */
    isServiceWorkerPreviewAvailable() {
        const app = eXeLearning?.app;
        // Use app.getPreviewServiceWorker() which handles BASE_PATH correctly
        // by falling back to registration.active when controller is null
        const hasSW = typeof app?.getPreviewServiceWorker === 'function' && app.getPreviewServiceWorker() !== null;
        return (
            'serviceWorker' in navigator &&
            hasSW &&
            typeof app?.sendContentToPreviewSW === 'function' &&
            typeof window.SharedExporters?.generatePreviewForSW === 'function'
        );
    }

    /**
     * Refresh the preview content
     * Uses Service Worker approach for unified export/preview rendering
     */
    async refresh() {
        if (this.isLoading) {
            this._refreshRequested = true;
            return;
        }
        this._refreshRequested = false;

        // Ensure the Yjs change subscription is live: init() may have run before
        // the project loaded, in which case the ydoc update handler (auto-refresh
        // and active-content revocation) was never attached. Idempotent.
        this.subscribeToChanges();

        this.isLoading = true;
        this.showLoadingState();
        const trustState = this._previewTrustState();
        const generation = this._isolationGeneration;

        try {
            // Wait for SW to be ready if not immediately available
            const app = eXeLearning?.app;
            if (trustState === PREVIEW_TRUST_STATES.FILTERED &&
                !navigator.serviceWorker?.controller && typeof app?.waitForPreviewServiceWorker === 'function') {
                try { await app.waitForPreviewServiceWorker(); } catch { /* SW not available */ }
            }

            if (this._previewTrustState() === PREVIEW_TRUST_STATES.OPAQUE_ENABLED) {
                // Active content enabled: isolate the unfiltered snapshot in an
                // opaque-origin iframe — the host's routes when embedded, eXe's own
                // routes when self-hosted, a sandboxed browser document where there is
                // no server at all. All three fail closed to the filtered preview.
                const transport = this._previewTransport();
                if (transport === PREVIEW_TRANSPORTS.EMBEDDED_OPAQUE) {
                    await this._refreshEmbeddedOpaqueOrStayFiltered();
                } else if (transport === PREVIEW_TRANSPORTS.BROWSER_OPAQUE) {
                    await this.refreshWithBrowserSnapshot();
                } else if (transport === PREVIEW_TRANSPORTS.ELECTRON_OPAQUE) {
                    await this._refreshElectronOpaqueOrStayFiltered();
                } else {
                    await this._refreshOpaqueOrStayFiltered();
                }
            } else {
                // Default (filtered) — including the default embedded preview: a
                // same-origin surface. Filtered content is sanitized, so whitelisted
                // external videos play inline.
                await this._refreshFiltered();
            }
        } catch (error) {
            Logger.error('[PreviewPanel] Error generating preview:', error);
            if (this._previewTransport() === PREVIEW_TRANSPORTS.BROWSER_OPAQUE) {
                this._inlinedFiles = null;
                this._detachMediaHost();
            }
            this.showError(error.message);
        } finally {
            this.isLoading = false;
            this.hideLoadingState();
        }
        // The choice about scripts changed while this worked, and the refresh that change
        // asked for was swallowed above: render again, for the choice as it stands.
        if (!this._isPreviewVisible()) return;
        if (this._refreshRequested || this._previewTrustState() !== trustState ||
            (this._stillIsolating() && generation !== this._isolationGeneration)) await this.refresh();
    }

    /** False once scripts were blocked, or the grant revoked, under a refresh that isolates. */
    _stillIsolating() {
        return this._previewTrustState() === PREVIEW_TRUST_STATES.OPAQUE_ENABLED;
    }

    _isEmbeddedPreview() {
        return Boolean(eXeLearning?.app?.runtimeConfig?.isEmbedded);
    }

    _previewTrustState() {
        return getActivePreviewTrustState(this._projectId(), eXeLearning?.app?.runtimeConfig);
    }

    _previewTransport() {
        return resolvePreviewTransport(eXeLearning?.app?.runtimeConfig);
    }

    _getEmbeddedPreviewSnapshot() {
        if (this._embeddedPreviewSnapshot) return this._embeddedPreviewSnapshot;
        const config = eXeLearning?.app?.runtimeConfig?.embeddingConfig?.previewSnapshot;
        this._embeddedPreviewSnapshot = new EmbeddedPreviewSnapshot(config);
        return this._embeddedPreviewSnapshot;
    }

    _getSelfHostedPreviewSnapshot() {
        if (this._selfHostedPreviewSnapshot) return this._selfHostedPreviewSnapshot;
        const basePath = eXeLearning?.app?.getBasePath?.() || '';
        this._selfHostedPreviewSnapshot = new EmbeddedPreviewSnapshot(selfHostedPreviewSnapshotConfig(basePath));
        return this._selfHostedPreviewSnapshot;
    }

    /** Best-effort client delete; server-side TTL guarantees eventual expiry. */
    _disposeSelfHostedSnapshot() {
        if (!this._selfHostedPreviewSnapshot) return;
        this._selfHostedPreviewSnapshot
            .dispose()
            .catch(error => Logger.warn('[PreviewPanel] Opaque snapshot cleanup failed:', error));
    }

    _getElectronPreviewSnapshot() {
        if (this._electronPreviewSnapshot) return this._electronPreviewSnapshot;
        this._electronPreviewSnapshot = new ElectronPreviewSnapshot();
        return this._electronPreviewSnapshot;
    }

    /** Best-effort; the main process also drops the snapshot when the window closes. */
    _disposeElectronSnapshot() {
        if (!this._electronPreviewSnapshot) return;
        this._electronPreviewSnapshot
            .dispose()
            .catch(error => Logger.warn('[PreviewPanel] Electron snapshot cleanup failed:', error));
    }

    /** Invalidate pending work before removing the live document and its files. */
    _endOpaquePreview() {
        this._isolationGeneration++;
        for (const tab of this._inlinedTabs.keys()) tab.close();
        this._inlinedTabs.clear();
        this._inlinedFiles = null;
        this._disposeEmbeddedSnapshot();
        this._disposeSelfHostedSnapshot();
        this._disposeElectronSnapshot();
        this._clearOpaqueSandbox();
    }

    /**
     * The same for the embedded snapshot, which had no disposer of its own.
     *
     * Its dispose-and-null block was copy-pasted at each teardown site and MISSING from the
     * failure path, so an embedded preview that failed to load left its snapshot behind on
     * the host until the server's TTL swept it.
     */
    _disposeEmbeddedSnapshot() {
        if (!this._embeddedPreviewSnapshot) return;
        this._embeddedPreviewSnapshot
            .dispose()
            .catch(error => Logger.warn('[PreviewPanel] Embedded snapshot cleanup failed:', error));
        this._embeddedPreviewSnapshot = null;
    }

    /**
     * Put the template's own sandbox back before a same-origin (SW or inlined) load. An
     * opaque srcdoc document is dropped with it: the attribute only applies to the NEXT
     * navigation, so the author code already running would otherwise stay alive until one.
     */
    _clearOpaqueSandbox() {
        const defaults = [
            [this.iframe, this._defaultSandbox],
            [this.pinnedIframe, this._defaultPinnedSandbox],
        ];
        for (const [iframe, sandbox] of defaults) {
            if (!iframe) continue;
            cancelPreviewDocument(iframe);
            if (this._inlinedOpaque || iframe.getAttribute('sandbox') === EMBEDDED_PREVIEW_SANDBOX) {
                iframe.src = 'about:blank';
                iframe.removeAttribute('srcdoc');
            }
            if (sandbox === null) iframe.removeAttribute('sandbox');
            else iframe.setAttribute('sandbox', sandbox);
        }
        if (this._inlinedOpaque) this._inlinedFiles = null;
        this._inlinedOpaque = false;
        this._detachMediaHost();
    }

    /**
     * Opaque-enabled refresh with the fail-closed contract of the transport
     * matrix: when the snapshot routes cannot be reached the enable attempt
     * fails VISIBLY (alert modal), the grant is dropped, and the preview
     * re-renders filtered — never a silent same-origin fallback of unfiltered
     * content.
     */
    async _refreshOpaqueOrStayFiltered() {
        await this._refreshOpaqueOr(() => this.refreshWithOpaqueSnapshot(), 'Opaque');
    }

    /**
     * The shared fail-closed body. Both transports must drop the grant, throw away the
     * snapshot they were publishing into, and fall back to the filtered render.
     *
     * @param {() => Promise<void>} refresh The opaque refresh to attempt.
     * @param {string} kind Names the transport in the log line.
     */
    async _refreshOpaqueOr(refresh, kind) {
        const generation = this._isolationGeneration;
        try {
            await refresh();
        } catch (error) {
            if (generation !== this._isolationGeneration) return;
            Logger.error(`[PreviewPanel] ${kind} preview failed, staying filtered:`, error);
            disableActivePreviewContent(this._projectId());
            this._endOpaquePreview();
            eXeLearning?.app?.modals?.alert?.show?.({
                title: _('External scripts unavailable'),
                body: _(
                    'The isolated preview could not be loaded, so external scripts stay blocked and the filtered preview is shown instead.',
                ),
                contentId: 'error',
            });
            await this._refreshFiltered();
        }
    }

    /** Filtered same-origin preview: sanitized content over SW (or the inlined fallback). */
    async _refreshFiltered() {
        this._clearOpaqueSandbox();
        if (this.isServiceWorkerPreviewAvailable()) {
            await this.refreshWithServiceWorker();
        } else {
            // Fallback for cross-origin iframes where a Service Worker can't register.
            Logger.log('[PreviewPanel] SW not available, using the inlined preview fallback');
            await this.refreshWithInlinedPreview();
        }
    }

    /**
     * Embedded opaque-enabled refresh with the same fail-closed contract as the
     * self-hosted path: if the host's snapshot routes cannot be reached, the
     * enable attempt fails visibly, the grant is dropped, and the preview
     * re-renders filtered — never a silent same-origin fallback of unfiltered
     * content.
     */
    async _refreshEmbeddedOpaqueOrStayFiltered() {
        await this._refreshOpaqueOr(() => this.refreshWithEmbeddedSnapshot(), 'Embedded opaque');
    }

    /**
     * Electron: the main process is the capability server. It answers `preview://{id}/…`
     * from an in-memory snapshot with the same headers as eXe's HTTP route, and
     * `preview://{id}` is a different origin from the editor's `app://localhost` by scheme
     * and by host. The iframe keeps the same sandbox without `allow-same-origin`.
     */
    async _refreshElectronOpaqueOrStayFiltered() {
        await this._refreshOpaqueOr(() => this.refreshWithElectronSnapshot(), 'Electron opaque');
    }

    async refreshWithElectronSnapshot() {
        await this._refreshWithSnapshot(() => this._getElectronPreviewSnapshot(), 'electron');
    }

    /** The sandboxed frame gets a small loader. Its private port receives just the current page. */
    async refreshWithBrowserSnapshot() {
        const generation = this._isolationGeneration;
        const result = await this._generatePreviewFiles({ forOpaqueSnapshot: true });
        if (!result.success || !result.files) {
            throw new Error(result.error || 'Failed to generate opaque preview');
        }
        if (!result.files['index.html']) throw new Error('No index.html in generated files');
        const files = await this._prepareOpaqueMedia(result.files, generation);
        if (generation !== this._isolationGeneration || !this._stillIsolating()) return;
        this._inlinedFiles = files;
        this._inlinedOpaque = true;
        // The sandbox must be in place BEFORE navigation starts: an attribute
        // set while a document is already loading does not apply to that document.
        this.iframe?.setAttribute('sandbox', EMBEDDED_PREVIEW_SANDBOX);
        this.pinnedIframe?.setAttribute('sandbox', EMBEDDED_PREVIEW_SANDBOX);
        this._loadInlinedPage('index.html');
    }

    /**
     * Generate an UNFILTERED snapshot (author content byte-identical, active
     * detection still reported), add the external-media child, upload it
     * to eXe's own capability routes, and point the active iframe — sandboxed
     * without allow-same-origin — at the capability URL.
     */
    async refreshWithOpaqueSnapshot() {
        await this._refreshWithSnapshot(() => this._getSelfHostedPreviewSnapshot(), 'opaque');
    }

    async refreshWithEmbeddedSnapshot() {
        await this._refreshWithSnapshot(() => this._getEmbeddedPreviewSnapshot(), 'embedded');
    }

    /**
     * The shared body of the two above, which differed only in which snapshot they asked
     * for and in the wording of their errors — and so were a standing invitation for a fix
     * to land in one host's path and not the other's.
     *
     * @param {() => object} getSnapshot The snapshot to publish into.
     * @param {string} kind Names the transport in the errors this throws.
     */
    async _refreshWithSnapshot(getSnapshot, kind) {
        const generation = this._isolationGeneration;
        const result = await this._generatePreviewFiles({ forOpaqueSnapshot: true });
        if (!result.success || !result.files) {
            throw new Error(result.error || `Failed to generate ${kind} preview`);
        }
        const files = await this._prepareOpaqueMedia(result.files, generation);
        if (generation !== this._isolationGeneration) return;
        const snapshot = getSnapshot();
        const previewUrl = await snapshot.replace(files);
        if (generation !== this._isolationGeneration || !this._stillIsolating()) {
            // Published for a choice since withdrawn: none of it is shown.
            snapshot.dispose().catch(error => Logger.warn('[PreviewPanel] Snapshot cleanup failed:', error));
            return;
        }
        snapshot.applySandbox(this.iframe);
        snapshot.applySandbox(this.pinnedIframe);
        const targetIframe = this.isPinned ? this.pinnedIframe : this.iframe;
        if (!targetIframe) throw new Error(`The ${kind} preview iframe is unavailable`);
        targetIframe.removeAttribute('srcdoc');
        targetIframe.src = previewUrl;
    }

    /**
     * External media in the opaque snapshot: an opaque origin fails the providers'
     * embedder checks (YouTube "Error 153"), so the snapshot carries the shared
     * external-media child, which offers each external embed as a box with a
     * button. The host keeps ordinary videos in place and shows a separate panel for
     * iDevices that ask questions. The host is attached before
     * the frame navigates, so it is listening when the child announces itself.
     *
     * Neither bundle is a reason to refuse the isolated preview: without them (offline in
     * a PWA that never fetched them) the snapshot is shown with its embeds as written.
     *
     * @param {Record<string, string|Uint8Array|ArrayBuffer>} generatedFiles
     * @returns {Promise<Record<string, string|Uint8Array|ArrayBuffer>>}
     */
    async _prepareOpaqueMedia(generatedFiles, generation) {
        let host;
        try {
            this._mediaChildSource ??= await fetchExternalMediaChild();
            host = await loadExternalMediaHost();
            if (generation !== this._isolationGeneration) return generatedFiles;
            this._attachMediaHost(host);
        } catch (error) {
            Logger.warn('[PreviewPanel] External media is unavailable in the isolated preview:', error);
            this._detachMediaHost();
            return generatedFiles;
        }
        return addExternalMediaChild(generatedFiles, this._mediaChildSource, host.deferProviderFrames);
    }

    /**
     * Keep ordinary videos in their original slots. Driven players use the panel.
     * Moving to a different preview frame disposes the previous player.
     *
     * Strict: only a provider the shared registry knows is framed in this page. A project
     * can be someone else's, and must not get to put an arbitrary page inside the editor's
     * own interface; any other embed keeps its link.
     */
    _attachMediaHost(host) {
        this._detachMediaHost();
        const iframe = this.isPinned ? this.pinnedIframe : this.iframe;
        if (!iframe) return;
        const body = iframe.closest('.preview-panel-body, .preview-pinned-body');
        let panel = body?.querySelector('.preview-media-panel');
        if (body && !panel) {
            panel = document.createElement('div');
            panel.className = 'preview-media-panel';
            body.prepend(panel);
        }
        this._mediaHost = host.attach(iframe, {
            panel,
            inline: true,
            strings: externalMediaHostStrings(),
            policy: { strict: true },
        });
    }

    _detachMediaHost() {
        this._mediaHost?.detach();
        this._mediaHost = null;
    }

    /**
     * Refresh preview using Service Worker approach
     * Generates HTML export files and sends them to the SW for serving
     */
    async refreshWithServiceWorker() {
        Logger.log('[PreviewPanel] Generating preview files for SW...');
        const files = await this._generatePreviewFilesOrThrow();

        Logger.log(`[PreviewPanel] Generated ${Object.keys(files).length} files, sending to SW...`);

        // Send files to Service Worker. The buffers are transferred, so a resend after the
        // app re-registers a dead worker needs freshly generated files.
        const app = eXeLearning.app;
        try {
            await app.sendContentToPreviewSW(
                files,
                { openExternalLinksInNewWindow: true },
                { regenerateFiles: () => this._generatePreviewFilesOrThrow() }
            );
        } catch (error) {
            if (this.isServiceWorkerPreviewAvailable()) {
                throw error;
            }
            // The app gave up on the Service Worker (recovery failed): degrade instead of erroring.
            Logger.warn('[PreviewPanel] Preview Service Worker unavailable, using the inlined fallback:', error);
            await this.refreshWithInlinedPreview();
            return;
        }

        // Recovery of a filtered tab must not navigate an approved panel.
        if (!this._stillIsolating()) this.loadPreviewFromServiceWorker();

        Logger.log('[PreviewPanel] Preview loaded via Service Worker');
    }

    /**
     * Generate the preview files, turning a failed result into an exception.
     * @returns {Promise<Object>} Map of file paths to content
     * @private
     */
    async _generatePreviewFilesOrThrow() {
        const result = await this._generatePreviewFiles();
        if (!result.success || !result.files) {
            throw new Error(result.error || 'Failed to generate preview files');
        }
        return result.files;
    }

    /**
     * Refresh the FILTERED preview as an inlined document (fallback when the SW is not
     * available). Generates the preview files, inlines resources and loads the page through
     * `srcdoc` with no sandbox, so it keeps the editor origin exactly like the SW preview.
     * Used in cross-origin iframe environments where Service Workers can't register.
     */
    async refreshWithInlinedPreview() {
        const result = await this._generatePreviewFiles();

        if (!result.success || !result.files) {
            throw new Error(result.error || 'Failed to generate preview');
        }

        if (!result.files['index.html']) {
            throw new Error('No index.html in generated files');
        }

        // Store files for multi-page navigation
        this._inlinedFiles = result.files;
        this._inlinedOpaque = false;

        // Load the first page
        this._loadInlinedPage('index.html');

        Logger.log('[PreviewPanel] Preview loaded via the inlined fallback');
    }

    /**
     * Generate preview export files used by both SW and blob URL modes.
     * @returns {Promise<{success: boolean, files?: Object, error?: string}>}
     * @private
     */
    async _generatePreviewFiles({ forOpaqueSnapshot = false } = {}) {
        const yjsBridge = eXeLearning?.app?.project?._yjsBridge;
        if (!yjsBridge?.documentManager) {
            throw new Error('Yjs document manager not available');
        }

        const SharedExporters = window.SharedExporters;
        if (!SharedExporters?.generatePreviewForSW) {
            throw new Error('SharedExporters.generatePreviewForSW not available');
        }

        const selectedTheme = eXeLearning.app?.themes?.selected;
        const theme = selectedTheme?.id || selectedTheme?.name || 'base';

        // Inspect author code without altering it only for isolated documents.
        const previewContentPolicy = forOpaqueSnapshot
            ? createReportingPreviewContentPolicy({ allowCustomTheme: isCustomTheme(selectedTheme) })
            : createPreviewContentPolicy();

        const result = await SharedExporters.generatePreviewForSW(
            yjsBridge.documentManager,
            null, // assetCache (legacy)
            yjsBridge.resourceFetcher || null,
            yjsBridge.assetManager || null,
            {
                theme,
                nativeMedia: forOpaqueSnapshot && this._previewTransport() === PREVIEW_TRANSPORTS.BROWSER_OPAQUE,
                previewContentPolicy,
            },
        );
        this._updateActiveContentIndicator(result.activeContentReport);
        return result;
    }

    _projectId() {
        return eXeLearning?.app?.project?._yjsBridge?.documentManager?.projectId ?? null;
    }

    _updateActiveContentIndicator(report) {
        this._activeContentReport = report || null;
        if (this._previewTransport() === PREVIEW_TRANSPORTS.BROWSER_OPAQUE) {
            const visible = report?.categories?.some(value =>
                ['script', 'svg-script', 'javascript-url', 'event-handler', 'svg-event-handler'].includes(value));
            for (const button of [this.activeContentButton, this.pinnedActiveContentButton]) {
                if (!button) continue;
                button.hidden = !visible;
                button.removeAttribute('aria-pressed');
                button.setAttribute('aria-label', _('About author scripts in this resource'));
                button.setAttribute('title', _('About author scripts in this resource'));
                const label = button.querySelector('.active-content-label');
                if (label) label.textContent = _('Author scripts');
            }
            return;
        }
        const customTheme = isCustomTheme(eXeLearning.app?.themes?.selected);
        const visible = Boolean(report && (report.activeContentFound || customTheme));
        const enabled = visible && isActivePreviewContentEnabled(this._projectId());
        const label = customTheme
            ? enabled ? _('Block custom content') : _('Preview custom theme and project code in isolation')
            : enabled
            ? _('External scripts are active — click to block them again')
            : _('External scripts are disabled in the editor preview');
        const shortLabel = customTheme
            ? enabled ? _('Block custom content') : _('Preview custom theme')
            : enabled
            ? _('External scripts active')
            : _('Allow external scripts');

        for (const button of [this.activeContentButton, this.pinnedActiveContentButton]) {
            if (!button) continue;
            button.hidden = !visible;
            button.setAttribute('aria-pressed', enabled ? 'true' : 'false');
            button.setAttribute('aria-label', label);
            button.setAttribute('title', label);
            button.classList.toggle('is-active', enabled);
            const labelEl = button.querySelector('.active-content-label');
            if (labelEl) labelEl.textContent = shortLabel;
        }
    }

    _showActiveContentDialog() {
        if (this._previewTransport() === PREVIEW_TRANSPORTS.BROWSER_OPAQUE) {
            eXeLearning.app.modals.alert.show({
                title: _('Author scripts'),
                body: _('This resource contains scripts added by the author. They run in an isolated preview and can send data to other sites.'),
                contentId: 'info',
            });
            return;
        }
        const selectedTheme = eXeLearning.app?.themes?.selected;
        const customTheme = isCustomTheme(selectedTheme);
        if (!this._activeContentReport || (!this._activeContentReport.activeContentFound && !customTheme)) return;
        const modal = eXeLearning?.app?.modals?.confirm;
        if (!modal) return;

        const projectId = this._projectId();
        const generation = this._isolationGeneration;
        const enabled = isActivePreviewContentEnabled(projectId);
        const transport = this._previewTransport();
        const electronRestricted = transport === PREVIEW_TRANSPORTS.ELECTRON_BLOCKED;

        // The dialog reuses the toolbar pill's shield so both read as the same
        // control: amber shield-with-"!" to allow, teal shield-with-check to
        // block. The primary button repeats the shield in currentColor.
        const SHIELD = 'M12 3l7 3v5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z';
        const titleIcon = enabled
            ? `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#078e8e" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-4px;margin-inline-end:6px" aria-hidden="true"><path d="${SHIELD}"/><polyline points="9 11.5 11.2 13.7 15.2 9.3"/></svg>`
            : `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#c68a1a" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-4px;margin-inline-end:6px" aria-hidden="true"><path d="${SHIELD}"/><line x1="12" y1="8" x2="12" y2="12"/><circle cx="12" cy="15.4" r="0.6" fill="#c68a1a" stroke="none"/></svg>`;
        // Confirm-button glyph: crossed shield to block, check shield to allow.
        const confirmIcon = enabled
            ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-3px;margin-inline-end:6px" aria-hidden="true"><path d="${SHIELD}"/><line x1="4.5" y1="4" x2="19.5" y2="20"/></svg>`
            : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-3px;margin-inline-end:6px" aria-hidden="true"><path d="${SHIELD}"/><polyline points="9 11.5 11.2 13.7 15.2 9.3"/></svg>`;

        let title;
        let body;
        let confirmButtonText;
        let confirmHasIcon = true;
        if (electronRestricted) {
            title = _('External scripts blocked in the preview');
            body =
                `<p>${_('This project contains external scripts, disabled for security in the editor preview.')}</p>` +
                `<p>${_('External scripts cannot be allowed in the desktop application because the editor has access to native application features.')}</p>`;
            confirmButtonText = _('Keep blocked');
            confirmHasIcon = false;
        } else if (enabled) {
            title = _('Block external scripts in the preview');
            body =
                `<p>${_('External scripts are allowed in this preview.')}</p>` +
                `<p>${_('You can block them again at any time. Remember: allowing them was a trust decision and does not make the content safe.')}</p>`;
            confirmButtonText = _('Block external scripts');
        } else {
            title = _('Allow external scripts in the preview');
            body =
                `<p>${_('This project contains external scripts, disabled for security in the editor preview.')}</p>` +
                `<p>${_('Allowing them lets that code access the data available to the preview. This is a trust decision and does not make the content safe. Allow them only if you trust the project.')}</p>`;
            confirmButtonText = _('Allow external scripts');
            // Every transport that accepts the grant isolates the content; the embedded
            // host explains its own preview.
            if (transport !== PREVIEW_TRANSPORTS.EMBEDDED_OPAQUE) {
                body += `<p>${_('The preview will reload in an isolated context that cannot access your editor session. Press Play to watch an external video in its original position.')}</p>`;
            }
        }

        if (customTheme && !electronRestricted) {
            title = enabled ? _('Block custom content') : _('Preview custom theme');
            body = enabled
                ? _('Return to the default style and block project and theme scripts?')
                : _('The editor and print preview use a built-in style. The isolated preview will load the custom theme and run any scripts in the theme and project for this session. They can read preview data and make network requests. Continue only if you trust both.');
            confirmButtonText = enabled ? _('Block custom content') : _('Preview custom theme');
        }

        modal.show({
            title: titleIcon + title,
            body,
            confirmButtonText: confirmHasIcon ? confirmIcon + confirmButtonText : confirmButtonText,
            cancelButtonText: _('Cancel'),
            focusCancelButton: !enabled,
            confirmExec: async () => {
                if (generation !== this._isolationGeneration || projectId !== this._projectId() ||
                    selectedTheme !== eXeLearning.app?.themes?.selected) return;
                if (enabled || electronRestricted) {
                    disableActivePreviewContent(projectId);
                    this._endOpaquePreview();
                } else {
                    enableActivePreviewContent(projectId);
                }
                this._updateActiveContentIndicator(this._activeContentReport);
                await this.refresh();
            },
        });
    }

    /**
     * Load a specific page of the inlined preview.
     * Resolves the page from the stored files map, inlines resources,
     * injects the navigation handler and loads the page in its frame.
     * @param {string} pagePath - Path to the page (e.g., 'index.html', 'html/page2.html')
     */
    _loadInlinedPage(pagePath, tab) {
        const files = tab?.files ?? this._inlinedFiles;
        if (!files || !Object.hasOwn(files, pagePath) || !isHtmlEntry(pagePath)) {
            Logger.error('[PreviewPanel] No files available for inlined preview navigation');
            return;
        }

        let html = this._decodeFileContent(files[pagePath]);
        if (!html) {
            Logger.error(`[PreviewPanel] Page not found in files: ${pagePath}`);
            return;
        }

        if (!tab) this._inlinedCurrentPage = pagePath;
        const assets = tab || this._inlinedOpaque ? new Map() : null;
        html = this._inlineResources(html, files, assets);
        // A blob: URL minted by the editor is unreachable from an opaque origin (the browser
        // refuses the cross-origin blob fetch), so the opaque document gets links the parent
        // turns into a PDF.js tab instead of in-page placeholders.
        html = assets
            ? this._replacePdfEmbedsWithLinks(html, files)
            : this._replacePdfEmbedsForBlob(html, files);
        html = this._injectInlinedNavigationHandler(html, pagePath);
        this.injectHtmlToIframe(html, tab?.frame, assets);

        Logger.log(`[PreviewPanel] Inlined preview page loaded: ${pagePath}`);
    }

    /**
     * Inject a navigation handler script into an inlined preview page.
     * External links open directly in a new tab. Document/media links and
     * internal page links send postMessage to parent for handling.
     * @param {string} html - The HTML content
     * @param {string} currentPage - Current page path for relative resolution
     * @returns {string} HTML with navigation handler injected
     */
    _injectInlinedNavigationHandler(html, currentPage) {
        const script = `<script>
(function() {
    document.addEventListener('click', function(e) {
        var link = e.target.closest('a[href]');
        if (!link) return;
        var href = link.getAttribute('href');
        if (!href) return;

        // Allow anchors, mailto, javascript, blob, data
        if (/^(#|mailto:|javascript:|blob:|data:)/i.test(href)) return;

        // External links: open directly in new tab
        if (/^https?:\\/\\//i.test(href)) {
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener noreferrer external');
            return;
        }

        // Non-HTML resources (PDF, documents, media, etc.): ask parent to open as blob
        // Skip images — they may be handled by lightbox/gallery scripts
        var extMatch = href.match(/\\.([a-z0-9]+)(?:\\?[^#]*)?(#.*)?$/i);
        if (extMatch && !/^html?$/i.test(extMatch[1]) && !/^(jpe?g|png|gif|svg|webp|avif|ico|bmp|tiff?)$/i.test(extMatch[1])) {
            e.preventDefault();
            window.parent.postMessage({
                type: 'exe-blob-open-document',
                href: href,
                currentPage: ${JSON.stringify(currentPage)}
            }, '*');
            return;
        }

        // Internal HTML page: navigate via parent
        e.preventDefault();
        window.parent.postMessage({
            type: 'exe-blob-navigate',
            href: href,
            currentPage: ${JSON.stringify(currentPage)}
        }, '*');
    }, true);
})();
</script>`;
        // PDF.js embed rendering for the same-origin inlined fallback: renders the
        // [data-exe-pdf-src] placeholders (the opaque document has none; see _loadInlinedPage).
        const bp = (window.eXeLearning?.app?.getBasePath?.() || '') + '/';
        const pdfScript = `<script>
(function() {
    function initPdfEmbeds() {
        var embeds = document.querySelectorAll('[data-exe-pdf-src]');
        if (embeds.length === 0) return;
        import(${JSON.stringify(bp)}+'libs/pdfjs/pdf.min.js').then(function(m) {
            m.GlobalWorkerOptions.workerSrc = ${JSON.stringify(bp)}+'libs/pdfjs/pdf.worker.min.js';
            for (var i = 0; i < embeds.length; i++) renderPdfEmbed(m, embeds[i]);
        }).catch(function(err) {
            console.warn('[Preview] PDF.js load failed:', err);
        });
    }
    function renderPdfEmbed(pdfjsLib, el) {
        var src = el.getAttribute('data-exe-pdf-src');
        if (!src) return;
        var container = document.createElement('div');
        container.style.cssText = 'width:'+el.style.width+';height:'+el.style.height+';overflow:auto;background:#525659;position:relative';
        if (el.className) container.className = el.className;

        var tb = document.createElement('div');
        tb.className = 'exe-pdf-tb';
        tb.style.cssText = 'position:sticky;top:0;z-index:10;display:none;align-items:center;gap:4px;' +
            'padding:4px 8px;background:#323232;color:#d1d1d1;font:13px/1.4 system-ui;' +
            'box-shadow:0 1px 4px rgba(0,0,0,.5);user-select:none';
        var btnCss = 'background:none;border:1px solid #555;color:#d1d1d1;padding:2px 8px;border-radius:3px;cursor:pointer;font:inherit;line-height:1.2';
        var spCss = 'width:1px;height:20px;background:#555;margin:0 2px';
        tb.innerHTML = '<button class="ep" style="' + btnCss + '" title="Previous">\\u25C0</button>' +
            '<span><span class="epn">1</span> / <span class="epc">-</span></span>' +
            '<button class="en" style="' + btnCss + '" title="Next">\\u25B6</button>' +
            '<span style="' + spCss + '"></span>' +
            '<button class="ezo" style="' + btnCss + '" title="Zoom out">\\u2212</button>' +
            '<span class="ezl">100%</span>' +
            '<button class="ezi" style="' + btnCss + '" title="Zoom in">+</button>' +
            '<button class="efw" style="' + btnCss + '" title="Fit width">\\u2194</button>' +
            '<span style="' + spCss + '"></span>' +
            '<button class="edl" style="' + btnCss + '" title="Download">\\u2913</button>';
        container.appendChild(tb);

        var pages = document.createElement('div');
        pages.style.cssText = 'display:flex;flex-direction:column;align-items:center;padding:8px 0;gap:4px';
        container.appendChild(pages);
        var loading = document.createElement('div');
        loading.textContent = 'Loading PDF\\u2026';
        loading.style.cssText = 'color:#ccc;font-family:system-ui;text-align:center;padding:1rem';
        pages.appendChild(loading);
        el.parentNode.replaceChild(container, el);
        pdfjsLib.getDocument({ url: src }).promise.then(function(pdf) {
            loading.remove();
            tb.style.display = 'flex';
            tb.querySelector('.epc').textContent = pdf.numPages;

            var fp, uv, isc, sc, cs = [];
            pdf.getPage(1).then(function(page) {
                fp = page; uv = page.getViewport({scale:1});
                isc = Math.min((container.clientWidth - 16) / uv.width, 2);
                sc = isc;
                return renderAll(sc);
            });

            function renderAll(s) {
                sc = s;
                tb.querySelector('.ezl').textContent = Math.round(s / isc * 100) + '%';
                var scrollRatio = 0;
                if (cs.length) {
                    var sh = container.scrollHeight - container.clientHeight;
                    if (sh > 0) scrollRatio = container.scrollTop / sh;
                }
                pages.innerHTML = ''; cs = [];
                var chain = Promise.resolve();
                for (var j = 1; j <= pdf.numPages; j++) {
                    (function(num) {
                        chain = chain.then(function() {
                            return pdf.getPage(num).then(function(pg) {
                                var vp = pg.getViewport({scale: s});
                                var c = document.createElement('canvas');
                                c.style.cssText = 'display:block;box-shadow:0 1px 4px rgba(0,0,0,0.3)';
                                c.width = vp.width; c.height = vp.height;
                                pages.appendChild(c); cs.push(c);
                                return pg.render({canvasContext: c.getContext('2d'), viewport: vp}).promise;
                            });
                        });
                    })(j);
                }
                return chain.then(function() {
                    var newSh = container.scrollHeight - container.clientHeight;
                    if (newSh > 0) container.scrollTop = scrollRatio * newSh;
                });
            }

            container.addEventListener('scroll', function() {
                var th = tb.offsetHeight + 8;
                for (var j = 0; j < cs.length; j++) {
                    if (cs[j].getBoundingClientRect().bottom - container.getBoundingClientRect().top > th) {
                        tb.querySelector('.epn').textContent = j + 1; break;
                    }
                }
            });
            tb.querySelector('.ep').onclick = function() {
                var n = +tb.querySelector('.epn').textContent;
                if (n > 1 && cs[n - 2]) cs[n - 2].scrollIntoView({behavior:'smooth', block:'start'});
            };
            tb.querySelector('.en').onclick = function() {
                var n = +tb.querySelector('.epn').textContent;
                if (n < pdf.numPages && cs[n]) cs[n].scrollIntoView({behavior:'smooth', block:'start'});
            };
            tb.querySelector('.ezi').onclick = function() { renderAll(sc * 1.25); };
            tb.querySelector('.ezo').onclick = function() { renderAll(sc / 1.25); };
            tb.querySelector('.efw').onclick = function() {
                renderAll(Math.min((container.clientWidth - 16) / uv.width, 2));
            };
            tb.querySelector('.edl').onclick = function() {
                pdf.getData().then(function(d) {
                    var b = new Blob([d], {type:'application/pdf'});
                    var u = URL.createObjectURL(b);
                    var a = document.createElement('a');
                    a.href = u;
                    var name = decodeURIComponent((src.split('/').pop() || 'document.pdf').split('?')[0].split('#')[0]);
                    a.download = name;
                    a.click();
                    setTimeout(function() { URL.revokeObjectURL(u); }, 60000);
                });
            };
        }).catch(function(err) {
            loading.textContent = 'Error loading PDF: ' + err.message;
            loading.style.color = '#ff6b6b';
        });
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initPdfEmbeds);
    } else {
        initPdfEmbeds();
    }
})();
</script>`;
        const allScripts = script + pdfScript;
        // Replace the LAST </body> to avoid matching inside inlined JS string literals
        const lastIndex = html.lastIndexOf('</body>');
        if (lastIndex !== -1) {
            return html.substring(0, lastIndex) + allScripts + html.substring(lastIndex);
        }
        // Fallback: append before closing html tag or at end
        return html + allScripts;
    }

    /**
     * Resolve relative path segments (../, ./) in a path.
     * @param {string} path - Path to resolve
     * @returns {string} Resolved path
     */
    _resolveRelativePath(path) {
        const parts = path.split('/');
        const resolved = [];
        for (const part of parts) {
            if (part === '..') {
                resolved.pop();
            } else if (part !== '.' && part !== '') {
                resolved.push(part);
            }
        }
        return resolved.join('/');
    }

    /**
     * Decode file content (ArrayBuffer/Uint8Array) to string
     * @param {ArrayBuffer|Uint8Array|string} content - File content
     * @returns {string|null} Decoded string or null
     */
    _decodeFileContent(content) {
        if (!content) return null;
        if (typeof content === 'string') return content;
        const decoder = new TextDecoder();
        return decoder.decode(content);
    }

    /**
     * Look up a resource path in the files map with multiple fallback strategies:
     * 1. Direct match
     * 2. Remove leading ../ segments
     * 3. Extract content/resources/... from absolute URLs
     * 4. Match by filename against content/resources/ entries
     * @param {Object} files - Map of file paths to content
     * @param {string} path - The resource path to look up
     * @returns {*} The file content or undefined
     */
    _findFileContent(files, path) {
        // 1. Direct match
        if (files[path] !== undefined) return files[path];

        // 2. Remove leading ./ and ../ segments (the export writes `./libs/...` from the
        //    root page and `../libs/...` from the html/ pages)
        const normalized = path.replace(/^(\.\.?\/)+/, '');
        if (files[normalized] !== undefined) return files[normalized];

        // 3. Extract content/resources/... from absolute URLs
        const resourceMatch = path.match(/content\/resources\/(.+)$/);
        if (resourceMatch) {
            const resourcePath = `content/resources/${resourceMatch[1]}`;
            if (files[resourcePath] !== undefined) return files[resourcePath];

            // 3b. Try matching just the filename against all content/resources/ entries
            const filename = resourceMatch[1].split('/').pop();
            if (filename) {
                for (const key of Object.keys(files)) {
                    if (key.startsWith('content/resources/') && key.endsWith('/' + filename)) {
                        return files[key];
                    }
                    // Also match direct filename (no subfolder)
                    if (key === `content/resources/${filename}`) {
                        return files[key];
                    }
                }
            }
        }

        return undefined;
    }

    /**
     * Inline CSS and JS resources into HTML.
     * Replaces <link rel="stylesheet" href="..."> with <style> blocks
     * and <script src="..."> with inline <script> blocks.
     * Also converts <img src="..."> and url(...) references inside the inlined CSS
     * to local URLs when the file is available.
     * @param {string} html - The HTML content
     * @param {Object} files - Map of file paths to content
     * @param {Map} [assets] - Page-local blobs for an opaque document
     * @returns {string} HTML with inlined resources
     */
    _inlineResources(html, files, assets) {
        // A relative fetch cannot reach a JSON iDevice template from the opaque page.
        if (assets) {
            // Some iDevices also store URLs in data attributes and escaped JSON.
            html = html.replace(/(\s(?:href|src|data|data-model-src|data-magnifysrc)=["']|&quot;)((?:\.\.?\/)*content\/resources\/[^"'&<>]+)/gi,
                (match, prefix, path) => {
                    // JSON iDevices can offer any packaged file for download. Ordinary document links open in the viewer.
                    if (prefix !== '&quot;') {
                        const mime = this._inlineMime(path);
                        const embedded = !/^\shref/i.test(prefix);
                        if (!/^(image|audio|video)\//.test(mime) && !(embedded && /^(text\/html|model\/)/.test(mime))) return match;
                    }
                    const file = this._findFileContent(files, path);
                    return file ? prefix + this._inlineUrl(file, path, assets) : match;
                },
            );
            html = html.replace(
                /(data-idevice-path="((?:\.\.?\/)*idevices\/[\w-]+\/)"[^>]*?data-idevice-template=")([\w.-]+\.html)"/gi,
                (match, prefix, dir, file) => {
                    const template = this._decodeFileContent(this._findFileContent(files, dir + file));
                    if (!template) return match;
                    return prefix + this.escapeHtml(template).replace(/"/g, '&quot;') + '"';
                },
            );
            // Games build icon URLs at runtime. Only installed iDevices have a public directory.
            html = html.replace(/data-idevice-path="(?:\.\.?\/)*idevices\/([\w-]+)\/"/gi,
                (_, name) => 'data-idevice-path="' + installedResource('files/perm/idevices/base/' + name + '/export/') + '"',
            );
        }

        // Inline CSS: <link rel="stylesheet" href="path"> (any attribute order)
        html = html.replace(
            /<link\s+(?=[^>]*rel=["']stylesheet["'])(?=[^>]*href=["']([^"']+)["'])[^>]*\/?>/gi,
            (match, href) => {
                let content = this._decodeFileContent(this._findFileContent(files, href));
                if (content) {
                    content = this._inlineCssUrls(content, this._resolveRelativePath(href.split(/[?#]/)[0]), files, assets);
                    const escaped = content.replace(/<\/style/gi, '<\\/style');
                    const safeHref = href.replace(/\*\//g, '* /');
                    return `<style>/* ${safeHref} */\n${escaped}</style>`;
                }
                return match;
            },
        );

        // Inline JS: <script src="path"> </script> (note: space inside tag is common)
        html = html.replace(
            /<script\s+[^>]*src=["']([^"']+)["'][^>]*>[^<]*<\/script>/gi,
            (match, src) => {
                // MathJax locates its own extensions and glyph ranges relative to its script.
                if (assets && /^(?:\.\.?\/)*libs\/exe_math\/tex-mml-svg\.js$/i.test(src)) {
                    return '<script src="' + installedResource('app/common/exe_math/tex-mml-svg.js') + '"></script>';
                }
                // An opaque document cannot fetch the export manifest's relative paths.
                if (assets && src.endsWith('libs/exe_elpx_download/exe_elpx_download.js')) {
                    return "<script>window.downloadElpx = () => parent.postMessage({type:'exe-download-elpx'},'*');</script>";
                }
                let content = this._decodeFileContent(this._findFileContent(files, src));
                if (content) {
                    if (assets && /^(?:\.\.?\/)*libs\/common\.js$/i.test(src)) {
                        content = 'window.MATHJAX_BASE_PATH=' + JSON.stringify(installedResource('app/common/exe_math')) + ';\n' + content;
                    }
                    // Relative imports have no directory in a data document. Resolve packaged module siblings.
                    const module = /\stype=["']module["']/i.test(match);
                    if (module && assets) {
                        const dir = src.slice(0, src.lastIndexOf('/') + 1);
                        content = content.replace(/(\bfrom\s*["'])\.\/([\w.-]+\.m?js)(["'])/g, (original, prefix, name, suffix) => {
                            const file = this._findFileContent(files, dir + name);
                            return file ? prefix + this._inlineUrl(file, name, assets) + suffix : original;
                        });
                    }
                    // Escape </script> inside JS to prevent premature tag closing
                    const escaped = content.replace(/<\/script/gi, '<\\/script');
                    const safeSrc = src.replace(/\*\//g, '* /');
                    return `<script${module ? ' type="module"' : ''}>/* ${safeSrc} */\n${escaped}</script>`;
                }
                return match;
            },
        );

        // Inline images: <img src="path">
        html = html.replace(
            /(<img\s+[^>]*src=["'])([^"']+)(["'][^>]*>)/gi,
            (match, prefix, src, suffix) => {
                // Skip data URIs and blob URLs
                if (src.startsWith('data:') || src.startsWith('blob:')) return match;
                const content = this._findFileContent(files, src);
                if (content && (content instanceof ArrayBuffer || content instanceof Uint8Array)) {
                    return `${prefix}${this._inlineUrl(content, src, assets)}${suffix}`;
                }
                return match;
            },
        );

        // Inline url() references inside style="…" attributes (author backgrounds), which the
        // stylesheet pass above never sees. Single-quoted data: URIs, so the attribute's own
        // double quotes survive.
        html = html.replace(
            /(\sstyle=")([^"]*url\([^"]*)(")/gi,
            (_match, prefix, css, suffix) => `${prefix}${this._inlineCssUrls(css, '', files, assets, "'")}${suffix}`,
        );

        // Inline local media: <video|audio|source|track src="path"> and <video poster="path">.
        // A tag may carry both src and poster, so the attributes are rewritten inside the tag.
        html = html.replace(/<(?:video|audio|source|track)\b[^>]*>/gi, tag =>
            tag.replace(/(\s(?:src|poster)=["'])([^"']+)(["'])/gi, (match, prefix, src, suffix) => {
                if (/^(data:|blob:|[a-z][a-z0-9+.-]*:\/\/)/i.test(src)) return match;
                const content = this._findFileContent(files, src);
                if (!(content instanceof ArrayBuffer || content instanceof Uint8Array || content instanceof Blob)) return match;
                if (!assets && content.byteLength > INLINE_MEDIA_MAX_BYTES) return match;
                return `${prefix}${this._inlineUrl(content, src, assets)}${suffix}`;
            }),
        );

        return html;
    }

    /**
     * Rewrite relative url(...) references in an inlined stylesheet to data URIs.
     * Once the CSS sits inside a blob: document, a reference such as the theme's
     * url(img/icons.png) can no longer resolve against the stylesheet's folder.
     * Absolute, external, data:, blob: and fragment references, and files missing
     * from the map, are left untouched.
     * @param {string} css - Stylesheet content
     * @param {string} cssPath - Stylesheet path inside the export (e.g. 'theme/style.css')
     * @param {Object} files - Map of file paths to content
     * @param {Map} [assets] - Page-local blobs
     * @param {string} [quote] - Quote character around the data URI (`'` inside a style attribute)
     * @returns {string} CSS with resolvable references replaced by data URIs
     */
    _inlineCssUrls(css, cssPath, files, assets, quote = '"') {
        const baseDir = cssPath.substring(0, cssPath.lastIndexOf('/') + 1);
        return css.replace(/url\(\s*(["']?)([^"')]+?)\1\s*\)/gi, (match, _quote, ref) => {
            if (/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(ref)) return match;
            const path = this._resolveRelativePath(baseDir + ref.split(/[?#]/)[0]);
            const content = this._findFileContent(files, path);
            return content ? `url(${quote}${this._inlineUrl(content, path, assets)}${quote})` : match;
        });
    }

    /**
     * Small resources use data URLs. Opaque frames mint their own URLs for media and large assets.
     * @param {ArrayBuffer|Uint8Array|string} content - File content
     * @param {string} path - File path or URL used to pick the MIME type
     * @param {Map} [assets] - Page-local blobs keyed by source content
     * @returns {string} A data URL or a placeholder for an opaque blob URL
     */
    _inlineUrl(content, path, assets) {
        if (assets) {
            if (!assets.has(content)) {
                const blob = content instanceof Blob ? content : new Blob([content], { type: this._inlineMime(path) });
                assets.set(content, { index: assets.size, blob });
            }
            return 'exe-preview-asset:' + assets.get(content).index;
        }
        const bytes = content instanceof ArrayBuffer ? new Uint8Array(content)
            : content instanceof Uint8Array ? content : new TextEncoder().encode(content);
        const mime = this._inlineMime(path);
        const chunks = [];
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
        }
        return `data:${mime};base64,${btoa(chunks.join(''))}`;
    }

    _inlineMime(path) {
        return DATA_URI_MIME_TYPES[path.split(/[?#]/)[0].split('.').pop().toLowerCase()] || 'application/octet-stream';
    }

    /**
     * Rewrite every embedded PDF element — <object data>, <embed src>, <iframe src> — with
     * `replace(src, originalHtml)`. The inlined document cannot load a relative PDF path, so
     * both inlined modes substitute something for the embed; what, depends on the origin.
     * @param {string} html - The HTML content
     * @param {(src: string, originalHtml: string) => string} replace
     * @returns {string}
     */
    _replacePdfEmbeds(html, replace) {
        html = html.replace(
            /<object([^>]*?)data=(["'])([^"']*\.pdf(?:[?#][^"']*)?)\2([^>]*)>[\s\S]*?<\/object>/gi,
            (match, _pre, _q, src) => replace(src, match),
        );
        html = html.replace(
            /<embed([^>]*?)src=(["'])([^"']*\.pdf(?:[?#][^"']*)?)\2([^>]*?)\/?>/gi,
            (match, _pre, _q, src) => replace(src, match),
        );
        html = html.replace(
            /<iframe([^>]*?)src=(["'])([^"']*\.pdf(?:[?#][^"']*)?)\2([^>]*)>[\s\S]*?<\/iframe>/gi,
            (match, _pre, _q, src) => replace(src, match),
        );
        return html;
    }

    /**
     * Same-origin inlined fallback: each PDF becomes a <div data-exe-pdf-src="blob:...">
     * placeholder that the injected PDF.js script renders in place.
     * @param {string} html - The HTML content
     * @param {Object} files - Files map of the inlined preview
     * @returns {string} HTML with PDF embeds replaced
     */
    _replacePdfEmbedsForBlob(html, files) {
        return this._replacePdfEmbeds(html, (src, original) => this._createPdfBlobPlaceholder(files, src, original));
    }

    /**
     * Opaque inlined document: a blob: URL minted by the editor cannot be fetched from an
     * opaque origin, and PDF.js cannot be imported into it either (module scripts need CORS),
     * so each PDF becomes a link. Clicking it goes through the navigation handler's
     * `exe-blob-open-document` path, and the EDITOR opens the PDF.js viewer in a new tab.
     * An embed whose file is not in the snapshot is left as it is.
     * @param {string} html - The HTML content
     * @returns {string}
     */
    _replacePdfEmbedsWithLinks(html, files = this._inlinedFiles) {
        return this._replacePdfEmbeds(html, (src, original) => {
            if (!this._findFileContent(files, src)) return original;
            const rawName = src.split('/').pop()?.split(/[?#]/)[0] || 'document.pdf';
            let name = rawName;
            try {
                name = decodeURIComponent(rawName);
            } catch {
                name = rawName;
            }
            return (
                `<p class="exe-preview-pdf-link"><a href="${this.escapeHtml(src)}">` +
                `${this.escapeHtml(_('Open the PDF in a new tab'))}: ${this.escapeHtml(name)}</a></p>`
            );
        });
    }

    /**
     * Create a blob URL placeholder div for a PDF embed element (same-origin fallback only).
     * @param {Object} files - Files map
     * @param {string} src - PDF source path
     * @param {string} originalHtml - Original element HTML (for dimension extraction)
     * @returns {string} Placeholder div HTML or original HTML if file not found
     * @private
     */
    _createPdfBlobPlaceholder(files, src, originalHtml) {
        const content = this._findFileContent(files, src);
        if (!content) return originalHtml;

        const bytes = content instanceof ArrayBuffer ? new Uint8Array(content)
            : content instanceof Uint8Array ? content : null;
        if (!bytes) return originalHtml;

        const blob = new Blob([bytes], { type: 'application/pdf' });
        const blobUrl = URL.createObjectURL(blob);
        if (!this._pdfEmbedBlobUrls) this._pdfEmbedBlobUrls = [];
        this._pdfEmbedBlobUrls.push(blobUrl);

        // Extract dimensions from original element
        const wMatch = originalHtml.match(/width=(["']?)(\d+(?:px|%)?)\1/i);
        const hMatch = originalHtml.match(/height=(["']?)(\d+(?:px|%)?)\1/i);
        const w = wMatch ? wMatch[2] : '100%';
        const h = hMatch ? hMatch[2] : '600px';

        return `<div data-exe-pdf-src="${blobUrl}" style="width:${w};height:${h}"></div>`;
    }

    /**
     * Check whether a MessageEvent source is one of the two preview iframes. Window identity
     * is the only usable signal: `event.origin` is "null" for the opaque document, and a
     * message without a source (or from any other window) is ignored.
     * @param {*} source
     * @returns {boolean}
     * @private
     */
    _isPreviewIframeSource(source) {
        if (!source) return false;
        const previewSource = this.iframe?.contentWindow || null;
        const pinnedSource = this.pinnedIframe?.contentWindow || null;
        return source === previewSource || source === pinnedSource;
    }

    /**
     * Load preview content from Service Worker
     * Sets iframe src to /viewer/index.html which is served by the SW
     */
    loadPreviewFromServiceWorker() {
        const targetIframe = this.isPinned ? this.pinnedIframe : this.iframe;

        if (!targetIframe) {
            Logger.error('[PreviewPanel] No iframe available');
            return;
        }

        // An inlined document (`srcdoc`) takes precedence over `src`, so it goes first; the
        // opaque sandbox was already cleared by the filtered refresh.
        targetIframe.removeAttribute('srcdoc');

        // Get base path for the viewer URL
        const basePath = eXeLearning.app?.getBasePath?.() || '';
        // The authoring preview makes the Teacher Mode toggle available so the author (the
        // teacher) can reveal their teacher-only content while editing, so the preview opts
        // in via ?exe-teacher=1. The toggle is still OFF by default; the parameter only makes
        // it available. Exported packages get no parameter and stay hidden by default.
        const viewerUrl = `${basePath}/viewer/index.html?exe-teacher=1`;

        // Reassigning src also reloads the same URL. A delayed second navigation can replace a newer preview.
        targetIframe.src = viewerUrl;

        Logger.log('[PreviewPanel] Preview iframe src set to:', viewerUrl);
    }

    /**
     * Extract preview to a new browser tab
     * Use the same preview transport as the panel
     */
    async extractToNewTab() {
        // Author markup stays inside an isolated frame or behind a sandboxed snapshot URL.
        if (this._previewTrustState() === PREVIEW_TRUST_STATES.OPAQUE_ENABLED) {
            const transport = this._previewTransport();
            if (transport === PREVIEW_TRANSPORTS.BROWSER_OPAQUE) {
                this._openInlinedTab();
                return;
            }
            const snapshot =
                transport === PREVIEW_TRANSPORTS.EMBEDDED_OPAQUE
                    ? this._embeddedPreviewSnapshot
                    : transport === PREVIEW_TRANSPORTS.ELECTRON_OPAQUE
                      ? this._electronPreviewSnapshot
                      : this._selfHostedPreviewSnapshot;
            const previewUrl = snapshot?.previewUrl;
            if (!previewUrl) {
                Logger.warn('[PreviewPanel] Opaque preview not ready; cannot open in a new tab');
                return;
            }
            // noreferrer: the tab holds the author's content, and the editor's address may
            // carry what the host put in it.
            window.open(previewUrl, '_blank', 'noopener,noreferrer');
            return;
        }
        // Filtered (default) — INCLUDING the embedded filtered preview: the
        // sanitized content is served same-origin by the SW at /viewer/, so we
        // open that (the same URL the panel iframe uses). This is why the
        // embedded filtered preview no longer needs an opaque snapshot to be
        // "opened in a new tab".
        try {
            Logger.log('[PreviewPanel] Extracting preview to new tab...');

            // Ensure SW has the latest content
            if (!this.isServiceWorkerPreviewAvailable()) {
                Logger.error('[PreviewPanel] Service Worker not available for preview');
                return;
            }

            // Refresh SW content before opening new tab
            await this.refreshWithServiceWorker();

            // Same viewer URL the panel iframe uses (loadPreviewFromServiceWorker):
            // getBasePath() resolves both the standalone layout and the plugin's
            // static base, so the old /workarea pathname hack is gone.
            const basePath = eXeLearning?.app?.getBasePath?.() || '';
            // Preview makes the Teacher Mode toggle available (the author is the teacher);
            // see loadPreviewFromServiceWorker(). Exported packages stay hidden by default.
            const viewerUrl = `${basePath}/viewer/index.html?exe-teacher=1`;

            // Open in new tab
            const newTab = window.open(viewerUrl, '_blank');

            if (newTab) {
                newTab.opener = null;
                this._popupWindow = newTab;
                this._setupPopupMonitor();
                Logger.log('[PreviewPanel] Preview opened in new tab');
            } else {
                Logger.warn('[PreviewPanel] Popup blocked - trying fallback');
                // Fallback: create a link and click it
                const a = document.createElement('a');
                a.href = viewerUrl;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.click();
            }
        } catch (error) {
            Logger.error('[PreviewPanel] Error extracting to new tab:', error);
        }
    }

    /** Keep the outer tab trusted. Author markup only enters its sandboxed frame. */
    _openInlinedTab() {
        if (!this._inlinedOpaque || !this._inlinedFiles) return;
        const win = window.open('', '_blank');
        if (!win) return;
        if (navigator.onLine === false) {
            win.opener = null;
            this._mountInlinedTab(win, this._inlinedFiles);
            return;
        }
        this._inlinedTabs.set(win, this._inlinedFiles);
        // Firefox passes the tab's incoming referrer to srcdoc. Suppress it on the first navigation.
        const link = win.document.createElement('a');
        link.href = (eXeLearning.app.getBasePath?.() || '') + '/app/preview.html';
        link.referrerPolicy = 'no-referrer';
        link.click();
    }

    _mountInlinedTab(win, files) {
        const doc = win.document;
        const panel = doc.getElementById('preview-media');
        if (!panel && doc.URL !== 'about:blank') {
            this._inlinedTabs.delete(win);
            return;
        }
        this._inlinedTabs.set(win, null);
        doc.documentElement.lang = document.documentElement.lang;
        doc.title = _('Preview');
        const frame = doc.createElement('iframe');
        frame.title = doc.title;
        frame.style.cssText = panel
            ? 'border:0;width:100%;flex:1'
            : 'border:0;width:100%;height:100%;position:fixed;inset:0';
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.setAttribute('sandbox', EMBEDDED_PREVIEW_SANDBOX);
        doc.body.append(frame);

        const tab = { frame, files };
        const receive = event => this._previewMessage(event, tab);
        win.addEventListener('message', receive);
        let media;
        win.addEventListener('pagehide', () => {
            win.removeEventListener('message', receive);
            this._inlinedTabs.delete(win);
            cancelPreviewDocument(frame);
            media?.detach();
        }, { once: true });
        this._loadInlinedPage('index.html', tab);
        if (!panel) return;
        loadExternalMediaHost(win).then(host => {
            if (!this._inlinedTabs.has(win)) return;
            media = host.attach(frame, { panel, inline: true, strings: externalMediaHostStrings(), policy: { strict: true } });
        }).catch(error => Logger.warn('[PreviewPanel] External media unavailable in preview tab:', error));
    }

    injectHtmlToIframe(html, targetIframe = this.isPinned ? this.pinnedIframe : this.iframe, assets) {

        if (!targetIframe) {
            Logger.error('[PreviewPanel] No iframe available');
            return;
        }

        loadPreviewDocument(targetIframe, html, assets);

        Logger.log('[PreviewPanel] Preview content loaded via srcdoc');
    }

    /**
     * Show loading state
     */
    showLoadingState() {
        const container = this.isPinned
            ? this.pinnedContainer?.querySelector('.preview-pinned-body')
            : this.panel?.querySelector('.preview-panel-body');
        container?.classList.add('preview-loading');
    }

    /**
     * Hide loading state
     */
    hideLoadingState() {
        const container = this.isPinned
            ? this.pinnedContainer?.querySelector('.preview-pinned-body')
            : this.panel?.querySelector('.preview-panel-body');
        container?.classList.remove('preview-loading');
    }

    /**
     * Show error message in preview
     * @param {string} message - Error message
     */
    showError(message) {
        const errorHtml = `
            <!DOCTYPE html>
            <html>
            <head>
                <style>
                    body {
                        font-family: Inter, system-ui, sans-serif;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        height: 100vh;
                        margin: 0;
                        background: #fafafa;
                        color: #666;
                    }
                    .error {
                        text-align: center;
                        padding: 40px;
                    }
                    h2 { color: #dc3545; margin-bottom: 16px; }
                    p { margin: 0; }
                </style>
            </head>
            <body>
                <div class="error">
                    <h2>Preview Error</h2>
                    <p>${this.escapeHtml(message)}</p>
                </div>
            </body>
            </html>
        `;
        this.injectHtmlToIframe(errorHtml);
    }

    /**
     * Toggle auto-refresh
     * @param {boolean} enabled - Enable/disable auto-refresh
     */
    setAutoRefresh(enabled) {
        this.autoRefreshEnabled = enabled;
        Logger.log('[PreviewPanel] Auto-refresh:', enabled ? 'enabled' : 'disabled');
    }

    // NOTE: The following legacy methods have been removed as part of Phase 4 cleanup:
    // - processUserThemeCssUrls(): CSS url() to data URL conversion - no longer needed
    //   since the Service Worker serves theme files directly via HTTP.
    // - blobToDataUrl(): Helper for processUserThemeCssUrls - also removed.

    /**
     * Escape HTML special characters
     * @param {string} text - Text to escape
     * @returns {string} Escaped text
     */
    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    /**
     * Cleanup resources
     */
    destroy() {
        // Unsubscribe from structure changes
        if (this._unsubscribeStructure) {
            this._unsubscribeStructure();
            this._unsubscribeStructure = null;
        }

        // Unsubscribe from ydoc updates
        if (this._onYdocUpdate) {
            const documentManager = eXeLearning?.app?.project?._yjsBridge?.documentManager;
            if (documentManager?.ydoc) {
                documentManager.ydoc.off('update', this._onYdocUpdate);
            }
            this._onYdocUpdate = null;
        }

        // Remove visibility change handler
        if (this._visibilityChangeHandler) {
            document.removeEventListener('visibilitychange', this._visibilityChangeHandler);
            this._visibilityChangeHandler = null;
        }

        if (this.refreshDebounceTimer) {
            clearTimeout(this.refreshDebounceTimer);
            this.refreshDebounceTimer = null;
        }

        // Clear content needed refresh timer
        if (this._contentNeededRefreshTimer) {
            clearTimeout(this._contentNeededRefreshTimer);
            this._contentNeededRefreshTimer = null;
        }

        // Clean up popup tracking
        this._popupWindow = null;
        this._clearPopupMonitor();

        window.removeEventListener('message', this._previewMessage);
        // Close recovery BroadcastChannel
        if (this._recoveryChannel) {
            this._recoveryChannel.close();
            this._recoveryChannel = null;
        }

        // Remove SW message listener
        if (this._swMessageHandler) {
            navigator.serviceWorker?.removeEventListener('message', this._swMessageHandler);
            this._swMessageHandler = null;
        }
        if (this._swContentNeededTimer) {
            clearTimeout(this._swContentNeededTimer);
            this._swContentNeededTimer = null;
        }

        // Revoke PDF embed blob URLs (from the same-origin inlined fallback)
        if (this._pdfEmbedBlobUrls) {
            this._pdfEmbedBlobUrls.forEach(url => URL.revokeObjectURL(url));
            this._pdfEmbedBlobUrls = null;
        }

        this._endOpaquePreview();
        this._selfHostedPreviewSnapshot = null;
        this._electronPreviewSnapshot = null;

        Logger.log('[PreviewPanel] Destroyed');
    }
}
