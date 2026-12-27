/**
 * EmbeddingBridge
 * Provides postMessage API for embedding eXeLearning in iframes.
 *
 * Enables parent windows (WordPress, Moodle, etc.) to:
 * - Open project files
 * - Request save/export
 * - Receive editor status updates
 *
 * Security:
 * - Only accepts messages from trusted origins
 * - Validates message structure before processing
 * - Responds only to the origin that sent the request
 *
 * Usage:
 *   const bridge = new EmbeddingBridge(app);
 *   bridge.init();
 */

import { applyHideUI } from './ui-visibility.js';
import { isImportCancelled } from '../workarea/interface/importResult.js';

export const EMBEDDING_CAPABILITIES = Object.freeze([
    'OPEN_FILE',         // Open .elpx file from bytes
    'REQUEST_SAVE',      // Get current project as bytes
    'CONFIRM_SAVE',      // Acknowledge persistence and return STATE
    'GET_PROJECT_INFO',  // Get project metadata
    'REQUEST_EXPORT',    // Export project in any format
    'GET_STATE',         // Get editor state (dirty, page count)
    'CONFIGURE',         // Runtime UI configuration
    'PROJECT_IMPORTED',  // DOCUMENT_LOADED identifies an imported project
    'THEME_REGISTRY_OVERRIDE', // Static hosts can provide the registry at startup
    'OPAQUE_PREVIEW',    // Author content runs in a separate sandbox
]);

// Use global AppLogger for debug-controlled logging
const getLogger = () => window.AppLogger || console;

export default class EmbeddingBridge {
    /**
     * @param {App} app - The main eXeLearning App instance
     * @param {Object} options - Configuration options
     * @param {string[]} [options.trustedOrigins=[]] - Allowed origins for the parent window (empty = any parent origin)
     */
    constructor(app, options = {}) {
        this.app = app;
        this.trustedOrigins = options.trustedOrigins || [];
        this.parentOrigin = null;
        this.version = window.eXeLearning?.version || 'unknown';
        this.messageHandler = null;

        this._pendingSave = null;
        this._documentReadyHandler = null;
        this._watchedDocumentManager = null;
        this._saveStatusHandler = null;
    }

    /**
     * Initialize the embedding bridge
     * Sets up message listener and announces ready state
     */
    init() {
        // Only initialize if we're in an iframe
        if (window.parent === window) {
            getLogger().log('[EmbeddingBridge] Not in iframe, skipping initialization');
            return;
        }

        // Setup message handler
        this.messageHandler = this.handleMessage.bind(this);
        window.addEventListener('message', this.messageHandler);

        // Announce ready state to parent (use '*' since we don't know origin yet)
        window.parent.postMessage({
            type: 'EXELEARNING_READY',
            version: this.version,
            capabilities: this.getCapabilities(),
        }, '*');

        // Listen for document ready and announce DOCUMENT_LOADED to parent
        this._listenForDocumentReady();

        getLogger().log('[EmbeddingBridge] Initialized, announced ready to parent');
    }

    /**
     * Listen for window.eXeLearning.documentReady and send DOCUMENT_LOADED to parent
     * @private
     */
    _listenForDocumentReady() {
        // The first load fires the event and resolves the promise. Announce it once.
        let announced = false;
        const onReady = () => {
            announced = true;
            this._announceDocumentLoaded();
        };
        this._documentReadyHandler = onReady;
        window.addEventListener('EXE_DOCUMENT_READY', onReady);
        window.eXeLearning?.documentReady?.then?.(() => {
            if (!announced && this._documentReadyHandler === onReady) onReady();
        });
    }

    get _awaitingInitialProject() {
        return this.app.runtimeConfig?.embeddingConfig?.initialProjectUrl && !this.app.project?.embeddedProjectLoaded;
    }

    /**
     * Announce document readiness to the parent window
     * @private
     */
    _announceDocumentLoaded() {
        this.parentOrigin ||= this.app.runtimeConfig?.parentOrigin || null;
        const origin = this.parentOrigin || '*';
        if (this._awaitingInitialProject) {
            window.parent.postMessage({ type: 'DOCUMENT_LOAD_ERROR', error: 'Initial project was not imported' }, origin);
            return;
        }
        const bridge = this.app.project?._yjsBridge;
        const documentManager = bridge?.documentManager;
        const navigation = documentManager?.getNavigation?.();
        this._watchDirtyState(documentManager);

        window.parent.postMessage({
            type: 'DOCUMENT_LOADED',
            projectImported: this.app.project?.embeddedProjectLoaded === true,
            projectId: bridge?.projectId || null,
            isDirty: documentManager?.isDirty || false,
            pageCount: navigation?.length || 0,
        }, origin);

        getLogger().log('[EmbeddingBridge] Announced DOCUMENT_LOADED to parent');
    }

    /**
     * Relay the document's dirty/saved transitions as PROJECT_DIRTY / PROJECT_SAVED events
     * @param {Object} documentManager
     * @private
     */
    _watchDirtyState(documentManager) {
        if (typeof documentManager?.on !== 'function' || this._watchedDocumentManager === documentManager) {
            return;
        }
        this._unwatchDirtyState();
        this._saveStatusHandler = ({ status } = {}) => {
            if (status === 'dirty') this.notifyDirty();
            else if (status === 'saved') this.notifySaved();
        };
        documentManager.on('saveStatus', this._saveStatusHandler);
        this._watchedDocumentManager = documentManager;
    }

    /**
     * Stop relaying the watched document's save status
     * @private
     */
    _unwatchDirtyState() {
        this._watchedDocumentManager?.off?.('saveStatus', this._saveStatusHandler);
        this._watchedDocumentManager = null;
        this._saveStatusHandler = null;
    }

    /**
     * Cleanup resources
     */
    destroy() {
        this._pendingSave = null;
        this._unwatchDirtyState();
        if (this.messageHandler) {
            window.removeEventListener('message', this.messageHandler);
            this.messageHandler = null;
        }
        if (this._documentReadyHandler) {
            window.removeEventListener('EXE_DOCUMENT_READY', this._documentReadyHandler);
            this._documentReadyHandler = null;
        }
    }

    /**
     * Get supported capabilities
     * @returns {string[]}
     */
    getCapabilities() {
        return [...EMBEDDING_CAPABILITIES];
    }

    /**
     * Handle incoming postMessage
     * @param {MessageEvent} event
     */
    async handleMessage(event) {
        // A preview or another nested frame is never the embedding host.
        if (event.source !== window.parent) return;

        // Security: Check origin if trusted origins are configured
        if (this.trustedOrigins.length > 0) {
            if (!this.trustedOrigins.includes(event.origin)) {
                getLogger().warn('[EmbeddingBridge] Rejected message from untrusted origin:', event.origin);
                return;
            }
        }

        // Validate message structure
        const { type, data, requestId } = event.data || {};
        if (!type) {
            return; // Ignore messages without type
        }

        // Store parent origin for responses
        this.parentOrigin = event.origin;

        getLogger().log(`[EmbeddingBridge] Received message: ${type}`);

        try {
            if ((type === 'REQUEST_SAVE' || type === 'REQUEST_EXPORT') && this._awaitingInitialProject) {
                throw new Error('Initial project was not imported');
            }
            switch (type) {
                case 'SET_TRUSTED_ORIGINS':
                    this.handleSetTrustedOrigins(data, requestId);
                    break;

                case 'OPEN_FILE':
                    await this.handleOpenFile(data, requestId);
                    break;

                case 'REQUEST_SAVE':
                    await this.handleSaveRequest(requestId, data?.confirmSave === true);
                    break;

                case 'CONFIRM_SAVE':
                    this.confirmSave(requestId);
                    this.handleGetState(requestId);
                    break;

                case 'GET_PROJECT_INFO':
                    await this.handleGetProjectInfo(requestId);
                    break;

                case 'REQUEST_EXPORT':
                    await this.handleExportRequest(data, requestId);
                    break;

                case 'GET_STATE':
                    this.handleGetState(requestId);
                    break;

                case 'CONFIGURE':
                    this.handleConfigure(data, requestId);
                    break;

                default:
                    // Unknown message type, ignore
                    break;
            }
        } catch (error) {
            getLogger().error(`[EmbeddingBridge] Error handling ${type}:`, error);
            this.postToParent({
                type: `${type}_ERROR`,
                requestId,
                error: error.message || 'Unknown error',
            });
        }
    }

    /**
     * Handle SET_TRUSTED_ORIGINS message
     * @param {Object} data
     * @param {string} requestId
     */
    handleSetTrustedOrigins(data, requestId) {
        if (data?.origins && Array.isArray(data.origins)) {
            this.trustedOrigins = data.origins;
            getLogger().log('[EmbeddingBridge] Trusted origins updated:', this.trustedOrigins);
        }

        this.postToParent({
            type: 'SET_TRUSTED_ORIGINS_SUCCESS',
            requestId,
        });
    }

    /**
     * Handle OPEN_FILE message
     * Opens a project from provided file bytes
     * @param {Object} data - { bytes: ArrayBuffer, filename: string }
     * @param {string} requestId
     */
    async handleOpenFile(data, requestId) {
        this._pendingSave = null;
        if (!data?.bytes) {
            throw new Error('Missing file bytes');
        }

        const filename = data.filename || 'project.elpx';
        const file = new File([data.bytes], filename, { type: 'application/zip' });

        const project = this.app.project;
        let result;
        if (typeof project?.importElpDirectly === 'function') {
            result = await project.importElpDirectly(file, { clearExisting: true });
        } else if (typeof project?.importFromElpxViaYjs === 'function') {
            result = await project.importFromElpxViaYjs(file, { clearExisting: true });
        } else if (typeof project?.importElpxFile === 'function') {
            result = await project.importElpxFile(file);
        } else if (project?._yjsBridge?.importer) {
            result = await project._yjsBridge.importer.importFromFile(file, { clearExisting: true });
        } else {
            throw new Error('Project import not available');
        }
        if (isImportCancelled(result)) throw new Error(result.error || 'Import cancelled');

        const uuid = crypto.randomUUID();
        window.eXeLearning.projectId = uuid;
        project.embeddedProjectLoaded = true;

        // OPEN_FILE runs outside the standard "open file" modal flow, so refresh UI explicitly.
        if (project && typeof project.refreshAfterDirectImport === 'function') {
            await project.refreshAfterDirectImport();
        }

        this.postToParent({
            type: 'OPEN_FILE_SUCCESS',
            requestId,
            projectId: uuid,
        });
    }

    /**
     * Handle REQUEST_SAVE message
     * Exports current project and sends bytes to parent
     * @param {string} requestId
     * @param {boolean} confirmSave Wait for a matching CONFIRM_SAVE after storage succeeds.
     */
    async handleSaveRequest(requestId, confirmSave = false) {
        if (confirmSave && !requestId) throw new Error('Missing save request ID');
        const project = this.app.project;
        const manager = project?._yjsBridge?.documentManager;
        const save = { requestId, manager, revision: manager?.changeRevision, origin: this.parentOrigin };
        this._pendingSave = save;

        // Try to export using available methods
        let data;
        let filename;

        if (project && typeof project.exportToElpxBlob === 'function') {
            data = await project.exportToElpxBlob();
            filename = project.getExportFilename?.() || 'project.elpx';
        } else if (project?._yjsBridge?.exporter) {
            data = await project._yjsBridge.exporter.exportToBlob();
            filename = project._yjsBridge.exporter.buildFilename?.() || 'project.elpx';
        } else if (project?._yjsBridge && window.SharedExporters?.quickExport) {
            // The ELPX export every build ships (same path as REQUEST_EXPORT with format "elpx").
            const bridge = project._yjsBridge;
            const result = await window.SharedExporters.quickExport(
                'elpx',
                bridge.documentManager,
                null,
                bridge.resourceFetcher,
                {},
                bridge.assetManager,
            );
            if (!result?.success || !result.data) {
                throw new Error(result?.error || 'Export failed');
            }
            data = result.data;
            filename = result.filename || 'project.elpx';
        } else {
            throw new Error('Export not available');
        }

        // WebKit can fail to read a large Blob rebuilt from already available ZIP bytes.
        const { bytes } = await this.normalizeExportData(data);

        if (!bytes.byteLength) throw new Error('Empty project export');
        if (save !== this._pendingSave || save.origin !== this.parentOrigin) return;
        save.delivered = this.postToParent({
            type: 'SAVE_FILE',
            requestId,
            bytes,
            filename,
            size: bytes.byteLength,
        });
        // Existing hosts acknowledge delivery. Opt-in hosts acknowledge a successful write.
        if (save.delivered && !confirmSave) this.confirmSave(requestId);
    }

    confirmSave(requestId) {
        const save = this._pendingSave;
        const manager = this.app.project?._yjsBridge?.documentManager;
        if (!save?.delivered || save.requestId !== requestId || save.origin !== this.parentOrigin || save.manager !== manager) {
            throw new Error('No matching save');
        }
        this._pendingSave = null;
        if (save.revision === manager?.changeRevision) manager?.markClean?.();
    }

    /**
     * Handle GET_PROJECT_INFO message
     * Returns metadata about the current project
     * @param {string} requestId
     */
    async handleGetProjectInfo(requestId) {
        const project = this.app.project;
        const documentManager = project?._yjsBridge?.documentManager;

        if (!documentManager) {
            throw new Error('No project loaded');
        }

        const metadata = documentManager.getMetadata();
        const navigation = documentManager.getNavigation();

        this.postToParent({
            type: 'PROJECT_INFO',
            requestId,
            projectId: project._yjsBridge.projectId,
            title: metadata?.get('title') || 'Untitled',
            author: metadata?.get('author') || '',
            description: metadata?.get('description') || '',
            language: metadata?.get('language') || 'en',
            theme: metadata?.get('theme') || 'base',
            pageCount: navigation?.length || 0,
            modifiedAt: metadata?.get('modifiedAt'),
        });
    }

    /**
     * Handle REQUEST_EXPORT message
     * Exports the project in any supported format via SharedExporters.quickExport()
     * @param {Object} data - { format: string, filename: string }
     * @param {string} requestId
     */
    async handleExportRequest(data, requestId) {
        const format = data?.format || 'elpx';
        const project = this.app.project;
        if (!project?._yjsBridge) {
            throw new Error('No project loaded');
        }

        const SharedExporters = window.SharedExporters;
        if (!SharedExporters?.quickExport) {
            throw new Error('Export system not available');
        }

        const bridge = project._yjsBridge;
        const exportOptions = { ...(data?.options || {}) };
        if (data?.filename && !exportOptions.filename) {
            exportOptions.filename = data.filename;
        }

        const result = await SharedExporters.quickExport(
            format,
            bridge.documentManager,
            null,  // assetCache (legacy)
            bridge.resourceFetcher,
            exportOptions,
            bridge.assetManager,
        );

        if (!result.success || !result.data) {
            throw new Error(result.error || 'Export failed');
        }

        const { bytes, mimeType } = await this.normalizeExportData(result.data);
        const filename = data?.filename || result.filename || this.getDefaultExportFilename(format);

        this.postToParent({
            type: 'EXPORT_FILE',
            requestId,
            bytes,
            filename,
            format,
            mimeType,
            size: bytes.byteLength,
        });
    }

    /**
     * Normalize export payload to ArrayBuffer
     * @param {ArrayBuffer|Blob|TypedArray} data
     * @returns {Promise<{bytes: ArrayBuffer, mimeType: string}>}
     */
    async normalizeExportData(data) {
        if (data instanceof Blob) {
            return {
                bytes: await data.arrayBuffer(),
                mimeType: data.type || 'application/octet-stream',
            };
        }
        if (data instanceof ArrayBuffer) {
            return { bytes: data, mimeType: 'application/octet-stream' };
        }
        if (ArrayBuffer.isView(data)) {
            return {
                bytes: data.buffer instanceof ArrayBuffer && data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
                    ? data.buffer
                    : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
                mimeType: 'application/octet-stream',
            };
        }
        throw new Error('Unsupported export data format');
    }

    /**
     * Get default export filename by format
     * @param {string} format
     * @returns {string}
     */
    getDefaultExportFilename(format) {
        const normalized = String(format || '').toLowerCase().replace('-', '');
        const extensionByFormat = {
            elp: 'elpx',
            elpx: 'elpx',
            epub: 'epub',
            epub3: 'epub',
            component: 'elp',
            block: 'elp',
            idevice: 'elp',
        };
        const ext = extensionByFormat[normalized] || 'zip';
        return `project.${ext}`;
    }

    /**
     * Handle GET_STATE message
     * Returns current editor state (dirty flag, project loaded, page count)
     * @param {string} requestId
     */
    handleGetState(requestId) {
        const bridge = this.app.project?._yjsBridge;
        this.postToParent({
            type: 'STATE',
            requestId,
            isDirty: bridge?.documentManager?.isDirty || false,
            hasProject: !!bridge,
            pageCount: bridge?.documentManager?.getNavigation()?.length || 0,
        });
    }

    /**
     * Handle CONFIGURE message
     * Allows runtime UI configuration (show/hide elements)
     * @param {Object} data - { hideUI: { fileMenu: bool, saveButton: bool, ... } }
     * @param {string} requestId
     */
    handleConfigure(data, requestId) {
        if (data?.hideUI) {
            applyHideUI(data.hideUI);
        }
        this.postToParent({ type: 'CONFIGURE_SUCCESS', requestId });
    }

    /**
     * Post message to parent window
     * @param {Object} message - Message to send
     * @returns {boolean} True when the parent received the message
     */
    postToParent(message) {
        if (window.parent === window || !this.parentOrigin) {
            return false;
        }
        try {
            window.parent.postMessage(message, this.parentOrigin);
            return true;
        } catch (e) {
            // If origin validation fails, try with '*' for same-origin iframes
            if (e.name === 'DataCloneError') {
                getLogger().error('[EmbeddingBridge] Cannot serialize message:', e);
                return false;
            }
            window.parent.postMessage(message, '*');
            return true;
        }
    }

    /**
     * Notify parent of project state change
     * @param {string} event - Event name
     * @param {Object} data - Event data
     */
    notifyParent(event, data = {}) {
        this.postToParent({
            type: 'EXELEARNING_EVENT',
            event,
            data,
        });
    }

    /**
     * Notify parent that the project has been modified
     */
    notifyDirty() {
        this.notifyParent('PROJECT_DIRTY', { isDirty: true });
    }

    /**
     * Notify parent that the project was saved
     */
    notifySaved() {
        this.notifyParent('PROJECT_SAVED', { isDirty: false });
    }
}
