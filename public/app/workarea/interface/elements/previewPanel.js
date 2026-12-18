/**
 * PreviewPanelManager
 * Manages the preview panel (slide-out and pinned modes)
 * with auto-refresh capability when content changes.
 */

import { createReportingPreviewContentPolicy, shouldInvalidatePreview } from '../../../utils/previewContentPolicy.js';
import { cancelPreviewDocument, loadPreviewDocument, PREVIEW_SANDBOX } from './preview/previewDocument.js';
import {
    addExternalMediaChild,
    decodeEntry,
    externalMediaHostStrings,
    fetchExternalMediaChild,
    isHtmlEntry,
    loadExternalMediaHost,
} from './preview/previewExternalMedia.js';

// Use global AppLogger for debug-controlled logging
const Logger = window.AppLogger || console;

// Types for packaged resources.
const PREVIEW_MIME_TYPES = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml',
    webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
    woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
    eot: 'application/vnd.ms-fontobject', css: 'text/css', json: 'application/json', js: 'text/javascript', mjs: 'text/javascript',
    html: 'text/html', htm: 'text/html', glb: 'model/gltf-binary', stl: 'model/stl',
    mp3: 'audio/mpeg', mp4: 'video/mp4', m4v: 'video/mp4', m4a: 'audio/mp4', webm: 'video/webm',
    ogg: 'audio/ogg', oga: 'audio/ogg', ogv: 'video/ogg', wav: 'audio/wav', vtt: 'text/vtt',
};

// A data: page and a blob: viewer cannot resolve relative paths to installed resources.
function installedResource(path) {
    const base = (window.eXeLearning?.app?.getBasePath?.() || '') + '/';
    return new URL(base + path, window.location.origin).href;
}

function isCustomTheme(theme) {
    return Boolean(theme && (theme.isUserTheme || theme.type !== 'base'));
}

// A filename can change or be reused when the author moves, renames or deletes a page.
function refreshedPage(previous, selection, pagePaths) {
    if (!previous?.page) return;
    if (selection !== previous.selection && pagePaths.has(selection)) {
        return { path: pagePaths.get(selection) };
    }
    const { page } = previous;
    for (const [id, path] of previous.pagePaths) {
        if (path === page.path) {
            const next = pagePaths.get(id);
            return next && { ...page, path: next };
        }
    }
    return page;
}

export default class PreviewPanelManager {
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

        // State
        this.isOpen = false;
        this.isPinned = false;
        this.isLoading = false;
        this.isMobileViewport = this._readStoredViewport() === 'mobile';
        this.refreshDebounceTimer = null;
        this.refreshDebounceDelay = 500; // 500ms debounce for responsive updates

        this._unsubscribeStructure = null;
        this._onYdocUpdate = null;
        this._preview = null;
        this._inlinedTabs = new Map();
        this._isolationGeneration = 0;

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
        this.resetToDefaultState();
        this.subscribeToChanges();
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

        const workarea = document.getElementById('workarea');
        workarea?.setAttribute('data-preview-pinned', 'false');
        this._unsubscribeChanges();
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

    _isPreviewVisible() {
        return this.isOpen || this.isPinned;
    }

    /**
     * Bind DOM events
     */
    bindEvents() {
        this._events?.abort();
        this._events = new AbortController();
        const { signal } = this._events;
        window.addEventListener('pagehide', () => this._endOpaquePreview(), { signal });
        // Slide-out panel events
        this.closeButton?.addEventListener('click', () => this.close(), { signal });
        this.overlay?.addEventListener('click', () => this.close(), { signal });
        this.extractButton?.addEventListener('click', () => this.extractToNewTab(), { signal });
        this.pinButton?.addEventListener('click', () => this.pin(), { signal });
        this.refreshButton?.addEventListener('click', () => this.refresh(), { signal });
        this.mobileButton?.addEventListener('click', () => this.toggleViewport(), { signal });
        this.activeContentButton?.addEventListener('click', () => this._showActiveContentDialog(), { signal });

        // Keyboard on close button
        this.closeButton?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                this.close();
            }
        }, { signal });

        // Pinned mode events
        this.pinnedExtractButton?.addEventListener('click', () => this.extractToNewTab(), { signal });
        this.unpinButton?.addEventListener('click', () => this.unpin(), { signal });
        this.pinnedRefreshButton?.addEventListener('click', () => this.refresh(), { signal });
        this.pinnedMobileButton?.addEventListener('click', () => this.toggleViewport(), { signal });
        this.pinnedActiveContentButton?.addEventListener('click', () => this._showActiveContentDialog(), { signal });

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
        }, { signal });

        this._previewMessage = async (event, tab) => {
            if (event.data === 'exe-preview-tab-ready' && event.origin === location.origin) {
                const pending = this._inlinedTabs.get(event.source);
                if (pending && !pending.frame && !event.source.closed) {
                    clearTimeout(pending.timeout);
                    this._mountInlinedTab(event.source, pending);
                }
                return;
            }
            const frame = tab?.frame ?? (this.isPinned ? this.pinnedIframe : this.iframe);
            if (!event.source || event.source !== frame?.contentWindow || event.origin !== 'null') return;
            const host = frame.ownerDocument.defaultView;
            if (tab && this._inlinedTabs.get(host) !== tab) return;
            const viewer = tab ?? this._preview;
            if (!viewer) return;
            const { files, page } = viewer;
            const opensFile = event.data?.type === 'exe-blob-open-document' || event.data?.type === 'exe-download-elpx';
            if (opensFile && !host.navigator.userActivation?.isActive) return;

            // Handle ELPX download requests from preview iframe (download-source-file iDevice)
            if (event.data?.type === 'exe-download-elpx') {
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
            if (event.data?.type === 'exe-blob-open-document' && typeof event.data.href === 'string') {
                const targetPath = this._packageEntry(event.data.href, page?.path)?.path;
                const fileContent = targetPath && Object.hasOwn(files, targetPath) && files[targetPath];
                if (fileContent) {
                    // Browsers require activation on the opening tab. Desktop delegates local windows to the editor.
                    const opener = location.protocol === 'app:' ? window : host;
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
                        // The built-in PDF viewer is unavailable in the opaque frame.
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
                        opener.open(wrapperUrl, '_blank', 'noopener,noreferrer');
                        setTimeout(() => {
                            URL.revokeObjectURL(wrapperUrl);
                            URL.revokeObjectURL(pdfBlobUrl);
                        }, 60000);
                    } else {
                        const blobUrl = URL.createObjectURL(blob);
                        opener.open(blobUrl, '_blank', 'noopener,noreferrer');
                        // Clean up after a delay to allow the browser to open the URL
                        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
                    }
                } else {
                    Logger.warn(`[PreviewPanel] Document not found in files: ${targetPath}`);
                }
                return;
            }

            if (event.data?.type === 'exe-blob-navigate' && typeof event.data.href === 'string') {
                const { href } = event.data;
                if (href.startsWith('#')) {
                    // A native anchor changes the isolated location without replacing the document.
                    viewer.page = { ...page, url: new URL(href, page.url ?? 'https://preview.invalid/') };
                    return;
                }
                const entry = this._packageEntry(href, page?.path);
                if (entry) this._loadInlinedPage(entry, viewer);
            }
        };
        window.addEventListener('message', this._previewMessage, { signal });
    }

    _unsubscribeChanges() {
        this._unsubscribeStructure?.();
        this._observedDoc?.off('update', this._onYdocUpdate);
        this._unsubscribeStructure = null;
        this._observedDoc = null;
        this._onYdocUpdate = null;
    }

    subscribeToChanges() {
        const project = eXeLearning?.app?.project;
        const bridge = project?._yjsBridge;
        if (!project?._yjsEnabled || !bridge) return;
        const documentManager = bridge.documentManager;
        if (this._observedDoc && this._observedDoc === documentManager?.ydoc) return;
        if (this._observedDoc) this._endOpaquePreview();
        this._unsubscribeChanges();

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

                if (shouldInvalidatePreview(origin, documentManager, transaction)) this._endOpaquePreview();
                if (this._isPreviewVisible()) this.scheduleRefresh();
            };
            this._observedDoc = documentManager.ydoc;
            this._observedDoc.on('update', this._onYdocUpdate);
            Logger.log('[PreviewPanel] Subscribed to Yjs document updates');
        }

        Logger.log('[PreviewPanel] Subscribed to Yjs changes (structure + content)');
    }

    /**
     * Schedule a debounced refresh
     */
    scheduleRefresh() {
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
        this._clearPanel();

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

    // A refresh in flight will render in the newly selected frame.
    _moveOpaquePreview(from, to) {
        if (!from || !to) return false;
        cancelPreviewDocument(from);
        from.src = 'about:blank';
        if (this.isLoading) {
            this._detachMediaHost();
            this.hideLoadingState();
            this.showLoadingState();
            return true;
        }
        if (!this._preview) return false;
        if (window.exeExternalMediaHost) this._attachMediaHost(window.exeExternalMediaHost);
        this._loadInlinedPage(this._preview.page);
        return true;
    }

    _endOpaquePreview() {
        for (const [tab, pending] of this._inlinedTabs) {
            clearTimeout(pending?.timeout);
            tab.close();
        }
        this._inlinedTabs.clear();
        this._clearPanel();
    }

    _clearPanel() {
        this._isolationGeneration++;
        clearTimeout(this.refreshDebounceTimer);
        this._refreshRequested = false;
        this.isLoading = false;
        this.hideLoadingState();
        this._preview = null;
        this._detachMediaHost();
        this._updateActiveContentIndicator(null);
        for (const frame of [this.iframe, this.pinnedIframe]) {
            if (!frame) continue;
            cancelPreviewDocument(frame);
            frame.removeAttribute('srcdoc');
            frame.src = 'about:blank';
        }
    }

    async refresh() {
        this.subscribeToChanges();
        if (this.isLoading) {
            this._refreshRequested = true;
            return;
        }

        this.isLoading = true;
        this.showLoadingState();
        const generation = this._isolationGeneration;
        try {
            const result = await this._generatePreviewFiles();
            if (generation !== this._isolationGeneration) return;
            if (!result.success || !result.files?.['index.html']) {
                throw new Error(result.error || 'No index.html in generated files');
            }
            const files = await this._prepareOpaqueMedia(result.files, generation);
            if (generation !== this._isolationGeneration) return;
            const { pagePaths = new Map() } = result;
            const selection = eXeLearning.app.project.structure?.getSelectNodeNavId?.();
            const page = refreshedPage(this._preview, selection, pagePaths);
            this._preview = { files, pagePaths, selection };
            this._updateActiveContentIndicator(result.activeContentReport);
            this._loadInlinedPage(page && Object.hasOwn(files, page.path) ? page : undefined);
        } catch (error) {
            if (generation !== this._isolationGeneration) return;
            Logger.error('[PreviewPanel] Error generating preview:', error);
            this._clearPanel();
            this.showError(error.message);
        } finally {
            if (generation === this._isolationGeneration) {
                this.isLoading = false;
                this.hideLoadingState();
                if (this._refreshRequested && this._isPreviewVisible()) {
                    this._refreshRequested = false;
                    await this.refresh();
                }
            }
        }
    }

    async _prepareOpaqueMedia(generatedFiles, generation) {
        let host;
        try {
            const child = this._mediaChildSource ?? await fetchExternalMediaChild();
            if (generation !== this._isolationGeneration) return generatedFiles;
            host = await loadExternalMediaHost();
            if (generation !== this._isolationGeneration) return generatedFiles;
            this._mediaChildSource = child;
            this._attachMediaHost(host);
        } catch (error) {
            if (generation !== this._isolationGeneration) return generatedFiles;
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

    async _generatePreviewFiles() {
        const yjsBridge = eXeLearning?.app?.project?._yjsBridge;
        if (!yjsBridge?.documentManager) {
            throw new Error('Yjs document manager not available');
        }

        const SharedExporters = window.SharedExporters;
        if (!SharedExporters?.generatePreviewFiles) {
            throw new Error('SharedExporters.generatePreviewFiles not available');
        }

        const selectedTheme = eXeLearning.app?.themes?.selected;
        const theme = selectedTheme?.id || selectedTheme?.name || 'base';

        return SharedExporters.generatePreviewFiles(
            yjsBridge.documentManager,
            null, // assetCache (legacy)
            yjsBridge.resourceFetcher || null,
            yjsBridge.assetManager || null,
            {
                theme,
                nativeMedia: true,
                nativeImages: true,
                previewContentPolicy: createReportingPreviewContentPolicy({ allowCustomTheme: isCustomTheme(selectedTheme) }),
            },
        );
    }

    _updateActiveContentIndicator(report) {
        const visible = report?.categories?.some(value =>
            ['script', 'svg-script', 'javascript-url', 'event-handler', 'svg-event-handler'].includes(value));
        for (const button of [this.activeContentButton, this.pinnedActiveContentButton]) {
            if (button) button.hidden = !visible;
        }
    }

    _showActiveContentDialog() {
        eXeLearning.app.modals.alert.show({
            title: _('Author scripts'),
            body: _('This resource contains scripts added by the author. They run in an isolated preview and can send data to other sites.'),
            contentId: 'info',
        });
    }

    _loadInlinedPage(position = { path: 'index.html' }, viewer = this._preview) {
        const { path: pagePath, url } = position;
        const files = viewer?.files;
        if (!files || !Object.hasOwn(files, pagePath) || !isHtmlEntry(pagePath)) {
            Logger.error('[PreviewPanel] No files available for inlined preview navigation');
            return;
        }

        let html = decodeEntry(files[pagePath]);
        if (!html) {
            Logger.error(`[PreviewPanel] Page not found in files: ${pagePath}`);
            return;
        }

        viewer.page = position;
        const assets = new Map();
        html = this._inlineResources(html, files, assets, pagePath);
        html = this._replacePdfEmbedsWithLinks(html, files, pagePath);
        html = this._injectInlinedNavigationHandler(html);
        const images = [];
        for (const name of Object.keys(files)) {
            if (!/^(?:content\/resources|theme)\//.test(name) || !this._inlineMime(name).startsWith('image/')) continue;
            this._inlineUrl(files[name], name, assets);
            images.push([name, assets.get(files[name]).index]);
        }
        this.injectHtmlToIframe(html, viewer.frame, assets, { page: pagePath, images, url });

        Logger.log(`[PreviewPanel] Inlined preview page loaded: ${pagePath}`);
    }

    /**
     * Inject a navigation handler script into an inlined preview page.
     * External links open directly in a new tab. Document/media links and
     * internal page links send postMessage to parent for handling.
     * @param {string} html - The HTML content
     * @returns {string} HTML with navigation handler injected
     */
    _injectInlinedNavigationHandler(html) {
        const script = `<script>
(function() {
    window.addEventListener('hashchange', function() {
        window.parent.postMessage({ type: 'exe-blob-navigate', href: location.hash || '#' }, '*');
    });
    document.addEventListener('click', function(e) {
        var link = e.target.closest('a[href]');
        if (!link) return;
        var href = link.getAttribute('href');
        if (!href) return;

        // Allow anchors, mailto, javascript, blob, data
        if (/^(#|mailto:|javascript:|blob:|data:)/i.test(href)) return;

        // The shared link handler mediates external links outside this sandbox.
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
                href: href
            }, '*');
            return;
        }

        // Internal HTML page: navigate via parent
        e.preventDefault();
        window.parent.postMessage({
            type: 'exe-blob-navigate',
            href: href
        }, '*');
    }, true);
})();
</script>`;
        // Replace the LAST </body> to avoid matching inside inlined JS string literals
        const lastIndex = html.lastIndexOf('</body>');
        if (lastIndex !== -1) {
            return html.substring(0, lastIndex) + script + html.substring(lastIndex);
        }
        // Fallback: append before closing html tag or at end
        return html + script;
    }

    /** Resolve within the exported package. Never substitute a different file with the same basename. */
    _packageEntry(ref, page = 'index.html') {
        if (typeof ref !== 'string' || /^(?:[a-z][a-z0-9+.-]*:|\/|#|\?)/i.test(ref)) return;
        try {
            const url = new URL(ref, 'https://preview.invalid/' + page);
            if (url.origin === 'https://preview.invalid') return { path: decodeURIComponent(url.pathname.slice(1)), url };
        } catch {
            // Invalid escapes do not name a packaged resource.
        }
    }

    _findFileContent(files, ref, page) {
        const path = this._packageEntry(ref, page)?.path;
        if (path && Object.hasOwn(files, path)) return files[path];
    }

    /**
     * Inline CSS and JS resources into HTML.
     * Replaces <link rel="stylesheet" href="..."> with <style> blocks
     * and <script src="..."> with inline <script> blocks.
     * Also converts <img src="..."> and url(...) references inside the inlined CSS
     * to local URLs when the file is available.
     * @param {string} html - The HTML content
     * @param {Object} files - Map of file paths to content
     * @param {Map} assets - Page-local blobs for an opaque document
     * @returns {string} HTML with inlined resources
     */
    _inlineResources(html, files, assets, page = 'index.html', nested = false) {
        const local = ref => this._findFileContent(files, ref, page);
        // A nested frame cannot read a blob URL minted by its opaque parent.
        if (!nested) {
            html = html.replace(/(<iframe\b[^>]*?\ssrc=["'])([^"']+)(["'])/gi, (match, prefix, ref, suffix) => {
                const path = this._packageEntry(ref, page)?.path;
                if (!path || !isHtmlEntry(path) || !Object.hasOwn(files, path)) return match;
                if (!assets.has(path)) {
                    // Render just the requested document of an extracted website, within its own directory.
                    const root = path.slice(0, path.lastIndexOf('/') + 1);
                    const child = (requested = path) => {
                        if (typeof requested !== 'string' || !requested.startsWith(root) ||
                            !isHtmlEntry(requested) || !Object.hasOwn(files, requested)) return;
                        const inner = new Map();
                        const body = this._inlineResources(decodeEntry(files[requested]), files, inner, requested, true);
                        return { html: body, page: requested, blobs: Array.from(inner.values(), item => item.blob) };
                    };
                    assets.set(path, { index: assets.size, child });
                }
                return prefix + 'exe-preview-asset:' + assets.get(path).index + suffix;
            });
        }
        // Some iDevices also store URLs in data attributes and escaped JSON.
        html = html.replace(/(\s(?:href|src|data|data-model-src|data-magnifysrc)=["']|&quot;)((?:\.\.?\/)*content\/resources\/[^"'&<>]+)/gi,
            (match, prefix, path) => {
                // JSON iDevices can offer any packaged file for download. Ordinary document links open in the viewer.
                if (prefix !== '&quot;') {
                    const mime = this._inlineMime(path);
                    const embedded = !/^\shref/i.test(prefix);
                    if (!/^(image|audio|video)\//.test(mime) && !(embedded && /^(text\/html|model\/)/.test(mime))) return match;
                }
                const file = local(path);
                return file ? prefix + this._inlineUrl(file, path, assets) : match;
            },
        );
        html = html.replace(
            /(data-idevice-path="((?:\.\.?\/)*idevices\/[\w-]+\/)"[^>]*?data-idevice-template=")([\w.-]+\.html)"/gi,
            (match, prefix, dir, file) => {
                const template = decodeEntry(local(dir + file));
                if (!template) return match;
                return prefix + this.escapeHtml(template).replace(/"/g, '&quot;') + '"';
            },
        );
        // Games build icon URLs at runtime. Only installed iDevices have a public directory.
        html = html.replace(/data-idevice-path="(?:\.\.?\/)*idevices\/([\w-]+)\/"/gi,
            (_, name) => 'data-idevice-path="' + installedResource('files/perm/idevices/base/' + name + '/export/') + '"',
        );

        // Inline styles resolve against the document. Linked sheets have their own directory.
        html = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>|\sstyle\s*=\s*(["']).*?\1/gis,
            (style, quote) => this._inlineCssUrls(style, page, files, assets, quote === '"' ? "'" : '"'),
        );

        // Inline CSS: <link rel="stylesheet" href="path"> (any attribute order)
        html = html.replace(
            /<link\s+(?=[^>]*rel=["']stylesheet["'])(?=[^>]*href=["']([^"']+)["'])[^>]*\/?>/gi,
            (match, href) => {
                let content = decodeEntry(local(href));
                if (content) {
                    content = this._inlineCssUrls(content, this._packageEntry(href, page)?.path, files, assets);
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
                if (/^(?:\.\.?\/)*libs\/exe_math\/tex-mml-svg\.js$/i.test(src)) {
                    return '<script src="' + installedResource('app/common/exe_math/tex-mml-svg.js') + '"></script>';
                }
                // An opaque document cannot fetch the export manifest's relative paths.
                if (src.endsWith('libs/exe_elpx_download/exe_elpx_download.js')) {
                    return "<script>window.downloadElpx = () => parent.postMessage({type:'exe-download-elpx'},'*');</script>";
                }
                let content = decodeEntry(local(src));
                if (content) {
                    if (/^(?:\.\.?\/)*libs\/common\.js$/i.test(src)) {
                        content = 'window.MATHJAX_BASE_PATH=' + JSON.stringify(installedResource('app/common/exe_math')) + ';\n' + content;
                    }
                    // Relative imports have no directory in a data document. Resolve packaged module siblings.
                    const module = /\stype=["']module["']/i.test(match);
                    if (module) {
                        const dir = src.slice(0, src.lastIndexOf('/') + 1);
                        content = content.replace(/(\b(?:from|import)\s*(?:\(\s*)?["'])\.\/([\w.-]+\.m?js)(["'])/g, (original, prefix, name, suffix) => {
                            const file = local(dir + name);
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

        // Only exact, literal package references can be resolved before execution.
        html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, script => script.replace(
            /(\b(?:fetch|import)\s*\(\s*)(["'])([^"'\s]+)\2(?=\s*[,)])/g,
            (match, prefix, quote, ref) => {
                const file = local(ref);
                return file ? prefix + quote + this._inlineUrl(file, ref, assets) + quote : match;
            },
        ));

        // Inline images: <img src="path">
        html = html.replace(
            /(<img\s+[^>]*src=["'])([^"']+)(["'][^>]*>)/gi,
            (match, prefix, src, suffix) => {
                // Skip data URIs and blob URLs
                if (src.startsWith('data:') || src.startsWith('blob:')) return match;
                const content = local(src);
                if (content && (content instanceof ArrayBuffer || content instanceof Uint8Array || content instanceof Blob)) {
                    return `${prefix}${this._inlineUrl(content, src, assets)}${suffix}`;
                }
                return match;
            },
        );

        // Inline local media: <video|audio|source|track src="path"> and <video poster="path">.
        // A tag may carry both src and poster, so the attributes are rewritten inside the tag.
        html = html.replace(/<(?:video|audio|source|track)\b[^>]*>/gi, tag =>
            tag.replace(/(\s(?:src|poster)=["'])([^"']+)(["'])/gi, (match, prefix, src, suffix) => {
                if (/^(data:|blob:|[a-z][a-z0-9+.-]*:\/\/)/i.test(src)) return match;
                const content = local(src);
                if (!(content instanceof ArrayBuffer || content instanceof Uint8Array || content instanceof Blob)) return match;
                return `${prefix}${this._inlineUrl(content, src, assets)}${suffix}`;
            }),
        );

        return html;
    }

    /**
     * Rewrite relative url(...) references in an inlined stylesheet to blob URLs.
     * Once the CSS sits inside an opaque document, a reference such as the theme's
     * url(img/icons.png) can no longer resolve against the stylesheet's folder.
     * Absolute, external, data:, blob: and fragment references, and files missing
     * from the map, are left untouched.
     * @param {string} css - Stylesheet content
     * @param {string} cssPath - Stylesheet path inside the export (e.g. 'theme/style.css')
     * @param {Object} files - Map of file paths to content
     * @param {Map} assets - Page-local blobs
     * @param {string} [quote] - Quote character around the URL (`'` inside a style attribute)
     * @returns {string} CSS with resolvable references replaced by URL placeholders
     */
    _inlineCssUrls(css, cssPath, files, assets, quote = '"') {
        const baseDir = cssPath.substring(0, cssPath.lastIndexOf('/') + 1);
        return css.replace(/url\(\s*(["']?)([^"')]+?)\1\s*\)/gi, (match, _quote, ref) => {
            if (/^([a-z][a-z0-9+.-]*:|\/|#)/i.test(ref)) return match;
            const path = this._packageEntry(baseDir + ref)?.path;
            const content = path && Object.hasOwn(files, path) && files[path];
            return content ? `url(${quote}${this._inlineUrl(content, path, assets)}${quote})` : match;
        });
    }

    // A native media Blob keeps its backing store through structured clone.
    _inlineUrl(content, path, assets) {
        if (!assets.has(content)) {
            const type = this._inlineMime(path);
            let blob = content instanceof Blob ? content : new Blob([content], { type });
            if (type.startsWith('image/') && blob.type !== type) blob = blob.slice(0, blob.size, type);
            assets.set(content, { index: assets.size, blob });
        }
        return 'exe-preview-asset:' + assets.get(content).index;
    }

    _inlineMime(path) {
        return PREVIEW_MIME_TYPES[path.split(/[?#]/)[0].split('.').pop().toLowerCase()] || 'application/octet-stream';
    }

    // PDF.js runs in its own trusted tab. Only rewrite PDFs present in this export.
    _replacePdfEmbedsWithLinks(html, files, page) {
        const replace = (original, _pre, _q, src) => {
            if (!this._findFileContent(files, src, page)) return original;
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
        };
        html = html.replace(
            /<object([^>]*?)data=(["'])([^"']*\.pdf(?:[?#][^"']*)?)\2([^>]*)>[\s\S]*?<\/object>/gi,
            replace,
        );
        html = html.replace(
            /<embed([^>]*?)src=(["'])([^"']*\.pdf(?:[?#][^"']*)?)\2([^>]*?)\/?>/gi,
            replace,
        );
        html = html.replace(
            /<iframe([^>]*?)src=(["'])([^"']*\.pdf(?:[?#][^"']*)?)\2([^>]*)>[\s\S]*?<\/iframe>/gi,
            replace,
        );
        return html;
    }

    /** The outer window is trusted. Only its sandboxed frame receives author markup. */
    extractToNewTab() {
        if (!this._preview) return;
        const desktop = location.protocol === 'app:';
        const win = window.open(desktop ? '/app/preview.html' : '', '_blank');
        if (!win) return;
        // Capture at the click, not when the detached shell eventually signals readiness.
        const tab = { files: this._preview.files, page: this._preview.page };
        this._inlinedTabs.set(win, tab);
        if (!desktop && navigator.onLine === false) {
            win.opener = null;
            this._mountInlinedTab(win, tab);
            return;
        }
        // A missing shell or a tab closed before it responds must not retain an entire export.
        tab.timeout = setTimeout(() => this._inlinedTabs.delete(win), 30000);
        if (desktop) return;
        // Suppress the incoming referrer on the first navigation.
        const link = win.document.createElement('a');
        link.href = (eXeLearning.app.getBasePath?.() || '') + '/app/preview.html';
        link.referrerPolicy = 'no-referrer';
        link.click();
    }

    _mountInlinedTab(win, tab) {
        const doc = win.document;
        const panel = doc.getElementById('preview-media');
        if (!panel && doc.URL !== 'about:blank') {
            this._inlinedTabs.delete(win);
            return;
        }

        doc.documentElement.lang = document.documentElement.lang;
        doc.title = _('Preview');
        const frame = doc.createElement('iframe');
        frame.title = doc.title;
        frame.style.cssText = panel
            ? 'border:0;width:100%;flex:1'
            : 'border:0;width:100%;height:100%;position:fixed;inset:0';
        frame.setAttribute('referrerpolicy', 'no-referrer');
        frame.setAttribute('sandbox', PREVIEW_SANDBOX);
        doc.body.append(frame);
        if (doc.activeElement === doc.body) frame.focus({ preventScroll: true });

        tab.frame = frame;
        const receive = event => this._previewMessage(event, tab);
        win.addEventListener('message', receive);
        let media;
        win.addEventListener('pagehide', () => {
            win.removeEventListener('message', receive);
            if (this._inlinedTabs.get(win) === tab) this._inlinedTabs.delete(win);
            cancelPreviewDocument(frame);
            media?.detach();
        }, { once: true });
        this._loadInlinedPage(tab.page, tab);
        if (!panel) return;
        loadExternalMediaHost(win).then(host => {
            if (win.closed || this._inlinedTabs.get(win) !== tab) return;
            media = host.attach(frame, { panel, inline: true, strings: externalMediaHostStrings(), policy: { strict: true } });
        }).catch(error => Logger.warn('[PreviewPanel] External media unavailable in preview tab:', error));
    }

    injectHtmlToIframe(html, targetIframe = this.isPinned ? this.pinnedIframe : this.iframe, assets, options) {

        if (!targetIframe) {
            Logger.error('[PreviewPanel] No iframe available');
            return;
        }

        targetIframe.setAttribute('sandbox', PREVIEW_SANDBOX);
        loadPreviewDocument(targetIframe, html, assets, options);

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
        this.panel?.querySelector('.preview-panel-body')?.classList.remove('preview-loading');
        this.pinnedContainer?.querySelector('.preview-pinned-body')?.classList.remove('preview-loading');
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
        this.injectHtmlToIframe(errorHtml, undefined, new Map());
    }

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
        this._unsubscribeChanges();

        this._events?.abort();
        this._endOpaquePreview();

        Logger.log('[PreviewPanel] Destroyed');
    }
}
