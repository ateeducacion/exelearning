/**
 * PreviewPanelManager
 * Manages the preview panel (slide-out and pinned modes)
 * with auto-refresh capability when content changes.
 */

import { createReportingPreviewContentPolicy, shouldInvalidatePreview } from '../../../utils/previewContentPolicy.js';
import { escapeHtml } from '../../utils/escapeHtml.js';
import { cancelPreviewDocument, loadPreviewDocument, PREVIEW_SANDBOX } from './preview/previewDocument.js';
import {
    addExternalMediaChild,
    collectImages,
    decodeEntry,
    inlineResources,
    isHtmlEntry,
    packageEntry,
    replacePdfEmbedsWithLinks,
} from './preview/previewResources.js';
import {
    attachPreviewMedia,
    fetchExternalMediaChild,
    loadExternalMediaHost,
} from './preview/previewExternalMedia.js';

// Use global AppLogger for debug-controlled logging
const Logger = window.AppLogger || console;

// Resolve against the editor's <base> even when its own URL is about:srcdoc (#2770).
function installedRoot() {
    const base = (window.eXeLearning?.app?.getBasePath?.() || '') + '/';
    return new URL(base, document.baseURI).href;
}

function isCustomTheme(theme) {
    return Boolean(theme && (theme.isUserTheme || theme.type !== 'base'));
}

// A filename can change or be reused when the author moves, renames or deletes a page.
function refreshedPage(previous, selection, pagePaths) {
    if (!previous?.page) return;
    if (selection !== undefined && selection !== previous.selection) {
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

        for (const button of [this.activeContentButton, this.pinnedActiveContentButton]) {
            button?.addEventListener('click', () => this._showActiveContentDialog(button), { signal });
        }

        // Keyboard shortcuts
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.isOpen && !this.isPinned && !e.target.closest?.('.modal')) {
                this.close();
            }
            // Ctrl+Shift+P to toggle preview
            if (e.ctrlKey && e.shiftKey && e.key === 'P') {
                e.preventDefault();
                this.toggle();
            }
        }, { signal });

        this._previewMessage = async (event, tab) => {
            if (event.data === 'exe-preview-tab-ready' && event.origin !== 'null' && event.origin === window.origin) {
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
                const entry = packageEntry(files, event.data.href, page?.path);
                if (entry?.content) {
                    const { path: targetPath, content: fileContent } = entry;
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
                        const bp = installedRoot();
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
                    Logger.warn(`[PreviewPanel] Document not found in files: ${event.data.href}`);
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
                const entry = packageEntry(files, href, page?.path);
                if (entry) this._loadInlinedPage({ path: entry.path, url: entry.url }, viewer);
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
        clearTimeout(this.refreshDebounceTimer);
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

        // This export already includes every edit that scheduled a refresh.
        clearTimeout(this.refreshDebounceTimer);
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
            // A page selected during export may only exist in the next snapshot.
            const selectedId = eXeLearning.app.project.structure?.getSelectNodeNavId?.();
            const selection = pagePaths.has(selectedId) ? selectedId : undefined;
            const page = refreshedPage(this._preview, selection, pagePaths);
            this._preview = { files, pagePaths, selection, ...collectImages(files) };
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

    // Pinning moves the active player to a different frame and container.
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
        this._mediaHost = attachPreviewMedia(host, iframe, panel);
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

    _showActiveContentDialog(button) {
        const notice = eXeLearning.app.modals.alert;
        const generation = this._isolationGeneration;
        notice.show({
            title: _('Author scripts'),
            body: _('This resource contains scripts added by the author. They run in an isolated preview without direct access to the editor. They can still send data to other sites, including answers you enter here.'),
            contentId: 'info',
        });
        notice.modalElement.addEventListener('hidden.bs.modal', () => {
            if (generation === this._isolationGeneration) button.focus();
        }, { once: true, signal: this._events.signal });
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
        const assets = new Map(viewer.assets);
        html = inlineResources(html, files, assets, pagePath, installedRoot());
        html = replacePdfEmbedsWithLinks(html, files, pagePath, _('Open the PDF in a new tab'));
        html = this._injectInlinedNavigationHandler(html);
        this.injectHtmlToIframe(html, viewer.frame, assets, { page: pagePath, images: viewer.images, url });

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

    /** The outer window is trusted. Only its sandboxed frame receives author markup. */
    extractToNewTab() {
        if (!this._preview) return;
        const desktop = location.protocol === 'app:';
        const win = window.open(desktop ? '/app/preview.html' : '', '_blank');
        if (!win) return;
        // Capture at the click, not when the detached shell eventually signals readiness.
        const tab = { ...this._preview };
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
        link.href = installedRoot() + 'app/preview.html';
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
            media = attachPreviewMedia(host, frame, panel);
        }).catch(error => Logger.warn('[PreviewPanel] External media unavailable in preview tab:', error));
    }

    injectHtmlToIframe(html, targetIframe = this.isPinned ? this.pinnedIframe : this.iframe, assets, options) {

        if (!targetIframe) {
            Logger.error('[PreviewPanel] No iframe available');
            return;
        }

        targetIframe.setAttribute('sandbox', PREVIEW_SANDBOX);
        loadPreviewDocument(targetIframe, html, assets, {
            ...options,
            teacher: true,
            retryLabel: _('Preview failed to load. Try again.'),
        });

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
                    <p>${escapeHtml(message)}</p>
                </div>
            </body>
            </html>
        `;
        this.injectHtmlToIframe(errorHtml, undefined, new Map());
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
