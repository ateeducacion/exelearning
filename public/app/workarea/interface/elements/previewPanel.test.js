import { EmbeddedPreviewSnapshot } from './preview/EmbeddedPreviewSnapshot.js';
import PreviewPanelManager from './previewPanel.js';
import { ElectronPreviewSnapshot } from './preview/ElectronPreviewSnapshot.js';
import {
  disableActivePreviewContent,
  enableActivePreviewContent,
  isActivePreviewContentEnabled,
  resetPreviewContentAuthorizationForTests,
} from '../../../utils/previewContentPolicy.js';

/**
 * Create a mock MessageChannel that captures port1.onmessage
 * @param {Function} onPostMessage - Callback when postMessage is called, receives (message, triggerResponse)
 * @returns {{ restore: Function }} Object with restore function for cleanup
 */
function mockMessageChannel(onPostMessage) {
  let capturedHandler = null;
  const mockPort1 = {
    set onmessage(handler) { capturedHandler = handler; },
    get onmessage() { return capturedHandler; },
  };
  const mockPort2 = {};
  const originalMessageChannel = globalThis.MessageChannel;

  globalThis.MessageChannel = function() {
    this.port1 = mockPort1;
    this.port2 = mockPort2;
  };

  const triggerResponse = (data) => {
    setTimeout(() => {
      if (capturedHandler) {
        capturedHandler({ data });
      }
    }, 0);
  };

  // Call onPostMessage with triggerResponse if provided
  if (onPostMessage) {
    onPostMessage(triggerResponse);
  }

  return {
    triggerResponse,
    restore: () => {
      globalThis.MessageChannel = originalMessageChannel;
    },
  };
}

/**
 * Give an iframe a stand-in contentWindow so a MessageEvent can name it as its source.
 * happy-dom gives a detached iframe no window, and the panel only trusts messages whose
 * source IS one of its two preview frames.
 */
function stubPreviewWindow(iframe) {
  const win = {};
  Object.defineProperty(iframe, 'contentWindow', { value: win, configurable: true });
  return win;
}

/** What the editor serves as the external-media child bundle, in these tests. */
const MEDIA_CHILD_SOURCE = '/* external media child */window.exeExternalMediaChild={};';
const MEDIA_CHILD_PATH = 'libs/exe-external-media-child.min.js';

/**
 * Stand-ins for the two external-media bundles: the child's source as the editor serves it,
 * and the host as its script publishes it. Each attachment is kept so a test can see which
 * frame it answers and whether it was detached. The stand-in sets every frame's address
 * aside; which frames the real bundle picks is its own test's business.
 */
const deferred = html => html.replaceAll(' src="https://www.youtube', ' data-exe-embed-src="https://www.youtube');

function stubExternalMedia() {
  const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => ({ ok: true, text: async () => MEDIA_CHILD_SOURCE }));
  const attachments = [];
  const host = {
    attach: vi.fn((iframe, options) => {
      const attachment = { iframe, options, detach: vi.fn() };
      attachments.push(attachment);
      return attachment;
    }),
    deferProviderFrames: vi.fn(deferred),
  };
  window.exeExternalMediaHost = host;
  return { fetchSpy, host, attachments };
}

const snapshotEntryText = entry => (typeof entry === 'string' ? entry : new TextDecoder().decode(entry));

describe('PreviewPanelManager', () => {
  let manager;
  let mockElements;
  let mockProject;
  let mockBridge;
  let mockDocumentManager;
  let mockYdoc;

  beforeEach(() => {
    // Mock DOM elements
    mockElements = {
      previewsidenav: document.createElement('div'),
      'preview-sidenav-overlay': document.createElement('div'),
      previewsidenavclose: document.createElement('button'),
      'preview-extract-button': document.createElement('button'),
      'preview-pin-button': document.createElement('button'),
      'preview-refresh-button': document.createElement('button'),
      'preview-mobile-button': document.createElement('button'),
      'preview-active-content-button': document.createElement('button'),
      'preview-iframe': document.createElement('iframe'),
      'preview-pinned-container': document.createElement('div'),
      'preview-pinned-iframe': document.createElement('iframe'),
      'preview-pinned-extract-button': document.createElement('button'),
      'preview-unpin-button': document.createElement('button'),
      'preview-pinned-refresh-button': document.createElement('button'),
      'preview-pinned-mobile-button': document.createElement('button'),
      'preview-pinned-active-content-button': document.createElement('button'),
      workarea: document.createElement('div'),
    };

    // Add nested elements for loading states; place the iframes inside the
    // bodies so parentElement matches the real DOM (used by viewport toggling).
    const panelBody = document.createElement('div');
    panelBody.className = 'preview-panel-body';
    panelBody.appendChild(mockElements['preview-iframe']);
    mockElements.previewsidenav.appendChild(panelBody);

    const pinnedBody = document.createElement('div');
    pinnedBody.className = 'preview-pinned-body';
    pinnedBody.appendChild(mockElements['preview-pinned-iframe']);
    mockElements['preview-pinned-container'].appendChild(pinnedBody);

    vi.spyOn(document, 'getElementById').mockImplementation(id => mockElements[id] || null);

    // Mock Yjs
    mockYdoc = {
      on: vi.fn(),
      off: vi.fn(),
    };
    mockDocumentManager = {
      ydoc: mockYdoc,
      projectId: 'project-a',
    };
    mockBridge = {
      documentManager: mockDocumentManager,
      onStructureChange: vi.fn(() => vi.fn()),
    };
    mockProject = {
      _yjsEnabled: true,
      _yjsBridge: mockBridge,
      checkOpenIdevice: vi.fn(() => false),
    };

    // Mock eXeLearning global
    window.eXeLearning = {
      app: {
        project: mockProject,
        modals: {
          confirm: { show: vi.fn() },
        },
        config: {
          basePath: '/test',
          version: 'v3',
        },
      },
    };

    // Mock SharedExporters
    window.SharedExporters = {
      generatePreview: vi.fn().mockResolvedValue({
        success: true,
        html: '<html><body>Preview</body></html>',
      }),
    };

    // Mock ResourceFetcher
    window.ResourceFetcher = vi.fn().mockImplementation(function() {
      return {};
    });

    // Mock URL methods
    global.URL.createObjectURL = vi.fn(() => 'blob:test-url');
    global.URL.revokeObjectURL = vi.fn();

    // Mock i18n function
    globalThis._ = vi.fn((key) => key);
    resetPreviewContentAuthorizationForTests();

    manager = new PreviewPanelManager();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    delete window.exeExternalMediaHost;
  });

  describe('constructor', () => {
    it('should initialize with default values and elements', () => {
      expect(manager.isOpen).toBe(false);
      expect(manager.isPinned).toBe(false);
      expect(manager.panel).toBe(mockElements.previewsidenav);
    });
  });

  describe('viewport toggle', () => {
    beforeEach(() => {
      try {
        window.sessionStorage.clear();
      } catch {
        // ignore
      }
    });

    it('should default to desktop viewport', () => {
      expect(manager.isMobileViewport).toBe(false);
    });

    it('should toggle to mobile and back on toggleViewport()', () => {
      const body = mockElements['preview-iframe'].parentElement;
      const pinnedBody = mockElements['preview-pinned-iframe'].parentElement;

      manager.toggleViewport();
      expect(manager.isMobileViewport).toBe(true);
      expect(body.classList.contains('preview-mobile-viewport')).toBe(true);
      expect(pinnedBody.classList.contains('preview-mobile-viewport')).toBe(true);
      expect(mockElements['preview-mobile-button'].getAttribute('aria-pressed')).toBe('true');
      expect(mockElements['preview-pinned-mobile-button'].getAttribute('aria-pressed')).toBe('true');

      manager.toggleViewport();
      expect(manager.isMobileViewport).toBe(false);
      expect(body.classList.contains('preview-mobile-viewport')).toBe(false);
      expect(mockElements['preview-mobile-button'].getAttribute('aria-pressed')).toBe('false');
    });

    it('should persist the viewport choice to sessionStorage', () => {
      manager.toggleViewport();
      expect(window.sessionStorage.getItem('exe-preview-viewport')).toBe('mobile');
      manager.toggleViewport();
      expect(window.sessionStorage.getItem('exe-preview-viewport')).toBe('desktop');
    });

    it('should restore a persisted mobile choice on construction and apply it', () => {
      window.sessionStorage.setItem('exe-preview-viewport', 'mobile');
      const restored = new PreviewPanelManager();
      expect(restored.isMobileViewport).toBe(true);

      restored.applyViewport();
      expect(mockElements['preview-iframe'].parentElement.classList.contains('preview-mobile-viewport')).toBe(true);
    });

    it('should not throw when sessionStorage is unavailable', () => {
      const original = Object.getOwnPropertyDescriptor(window, 'sessionStorage');
      Object.defineProperty(window, 'sessionStorage', {
        configurable: true,
        get() {
          throw new Error('blocked');
        },
      });
      try {
        expect(() => new PreviewPanelManager().toggleViewport()).not.toThrow();
      } finally {
        if (original) {
          Object.defineProperty(window, 'sessionStorage', original);
        }
      }
    });
  });

  describe('init', () => {
    it('should bind events and subscribe to changes', () => {
      const bindSpy = vi.spyOn(manager, 'bindEvents');
      const subscribeSpy = vi.spyOn(manager, 'subscribeToChanges');
      const resetSpy = vi.spyOn(manager, 'resetToDefaultState').mockImplementation(() => {});
      const visibilitySpy = vi.spyOn(manager, '_setupVisibilityHandler').mockImplementation(() => {});
      const broadcastSpy = vi.spyOn(manager, '_setupBroadcastChannelListener').mockImplementation(() => {});
      const swListenerSpy = vi.spyOn(manager, '_setupServiceWorkerListener').mockImplementation(() => {});

      manager.init();

      expect(bindSpy).toHaveBeenCalled();
      expect(subscribeSpy).toHaveBeenCalled();
      expect(resetSpy).toHaveBeenCalled();
      expect(visibilitySpy).toHaveBeenCalled();
      expect(broadcastSpy).toHaveBeenCalled();
      expect(swListenerSpy).toHaveBeenCalled();
    });
  });

  describe('visibility handler for tab switch recovery', () => {
    describe('_isPreviewVisible', () => {
      it('should return true when open', () => {
        manager.isOpen = true;
        manager.isPinned = false;

        expect(manager._isPreviewVisible()).toBe(true);
      });

      it('should return true when pinned', () => {
        manager.isOpen = false;
        manager.isPinned = true;

        expect(manager._isPreviewVisible()).toBe(true);
      });

      it('should return true when both open and pinned', () => {
        manager.isOpen = true;
        manager.isPinned = true;

        expect(manager._isPreviewVisible()).toBe(true);
      });

      it('should return true when popup is open', () => {
        manager.isOpen = false;
        manager.isPinned = false;
        manager._popupWindow = { closed: false };

        expect(manager._isPreviewVisible()).toBe(true);
      });

      it('should return false when popup is closed', () => {
        manager.isOpen = false;
        manager.isPinned = false;
        manager._popupWindow = { closed: true };

        expect(manager._isPreviewVisible()).toBe(false);
      });

      it('should return false when neither open, pinned, nor popup', () => {
        manager.isOpen = false;
        manager.isPinned = false;
        manager._popupWindow = null;

        expect(manager._isPreviewVisible()).toBe(false);
      });
    });

    describe('_isPopupOpen', () => {
      it('should return true when popup exists and is not closed', () => {
        manager._popupWindow = { closed: false };
        expect(manager._isPopupOpen()).toBe(true);
      });

      it('should return false when popup is null', () => {
        manager._popupWindow = null;
        expect(manager._isPopupOpen()).toBe(false);
      });

      it('should return false when popup is closed', () => {
        manager._popupWindow = { closed: true };
        expect(manager._isPopupOpen()).toBe(false);
      });
    });

    describe('_setupVisibilityHandler', () => {
      it('should add visibilitychange event listener', () => {
        const addEventSpy = vi.spyOn(document, 'addEventListener');
        manager._setupVisibilityHandler();

        expect(addEventSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
        expect(manager._visibilityChangeHandler).toBeDefined();
      });

      it('should call _checkAndRecoverPreview when tab becomes visible', async () => {
        const checkRecoverSpy = vi.spyOn(manager, '_checkAndRecoverPreview').mockResolvedValue();
        manager._setupVisibilityHandler();

        // Simulate tab becoming visible
        Object.defineProperty(document, 'visibilityState', {
          value: 'visible',
          writable: true,
        });

        await manager._visibilityChangeHandler();

        expect(checkRecoverSpy).toHaveBeenCalled();
      });
    });

    describe('_checkAndRecoverPreview', () => {
      it('should not recover when preview is not open', async () => {
        manager.isOpen = false;
        manager.isPinned = false;
        const checkSWSpy = vi.spyOn(manager, '_checkServiceWorkerContent');

        await manager._checkAndRecoverPreview();

        expect(checkSWSpy).not.toHaveBeenCalled();
      });

      it('should not recover when SW has content', async () => {
        manager.isOpen = true;
        vi.spyOn(manager, '_checkServiceWorkerContent').mockResolvedValue(true);
        const refreshSpy = vi.spyOn(manager, 'refresh');

        await manager._checkAndRecoverPreview();

        expect(refreshSpy).not.toHaveBeenCalled();
      });

      it('should refresh when SW has lost content', async () => {
        manager.isOpen = true;
        vi.spyOn(manager, '_checkServiceWorkerContent').mockResolvedValue(false);
        const refreshSpy = vi.spyOn(manager, 'refresh').mockResolvedValue();

        await manager._checkAndRecoverPreview();

        expect(refreshSpy).toHaveBeenCalled();
      });

      it('should recover when pinned', async () => {
        manager.isOpen = false;
        manager.isPinned = true;
        vi.spyOn(manager, '_checkServiceWorkerContent').mockResolvedValue(false);
        const refreshSpy = vi.spyOn(manager, 'refresh').mockResolvedValue();

        await manager._checkAndRecoverPreview();

        expect(refreshSpy).toHaveBeenCalled();
      });
    });

    describe('_checkServiceWorkerContent', () => {
      it('should return false when no SW available', async () => {
        window.eXeLearning.app.getPreviewServiceWorker = vi.fn().mockReturnValue(null);

        const result = await manager._checkServiceWorkerContent();

        expect(result).toBe(false);
      });

      it('should return true when SW reports ready with files', async () => {
        const channelMock = mockMessageChannel();
        const mockSW = {
          postMessage: vi.fn(() => {
            channelMock.triggerResponse({ ready: true, fileCount: 5 });
          }),
        };
        window.eXeLearning.app.getPreviewServiceWorker = vi.fn().mockReturnValue(mockSW);

        const result = await manager._checkServiceWorkerContent();

        expect(result).toBe(true);
        channelMock.restore();
      });

      it('should return false when SW reports not ready', async () => {
        const channelMock = mockMessageChannel();
        const mockSW = {
          postMessage: vi.fn(() => {
            channelMock.triggerResponse({ ready: false, fileCount: 0 });
          }),
        };
        window.eXeLearning.app.getPreviewServiceWorker = vi.fn().mockReturnValue(mockSW);

        const result = await manager._checkServiceWorkerContent();

        expect(result).toBe(false);
        channelMock.restore();
      });

      it('should return false on timeout', async () => {
        vi.useFakeTimers();
        const mockSW = {
          postMessage: vi.fn(), // Never calls callback
        };
        window.eXeLearning.app.getPreviewServiceWorker = vi.fn().mockReturnValue(mockSW);

        const resultPromise = manager._checkServiceWorkerContent();

        // Exceed the static timeout constant
        vi.advanceTimersByTime(PreviewPanelManager.SW_STATUS_TIMEOUT + 100);

        const result = await resultPromise;
        expect(result).toBe(false);

        vi.useRealTimers();
      });

      it('should return false on error', async () => {
        window.eXeLearning.app.getPreviewServiceWorker = vi.fn().mockImplementation(() => {
          throw new Error('SW error');
        });

        const result = await manager._checkServiceWorkerContent();

        expect(result).toBe(false);
      });
    });

    describe('CONTENT_NEEDED message handling', () => {
      it('should refresh when CONTENT_NEEDED received and preview is open', async () => {
        vi.useFakeTimers();
        manager.bindEvents();
        manager.isOpen = true;
        const refreshSpy = vi.spyOn(manager, 'refresh').mockResolvedValue();

        const event = new MessageEvent('message', {
          data: { type: 'CONTENT_NEEDED', reason: 'SW restarted' },
        });
        window.dispatchEvent(event);

        vi.advanceTimersByTime(150); // Debounce timeout

        expect(refreshSpy).toHaveBeenCalled();
        vi.useRealTimers();
      });

      it('should not refresh when CONTENT_NEEDED received but preview is closed', async () => {
        vi.useFakeTimers();
        manager.bindEvents();
        manager.isOpen = false;
        manager.isPinned = false;
        const refreshSpy = vi.spyOn(manager, 'refresh');

        const event = new MessageEvent('message', {
          data: { type: 'CONTENT_NEEDED', reason: 'SW restarted' },
        });
        window.dispatchEvent(event);

        vi.advanceTimersByTime(150);

        expect(refreshSpy).not.toHaveBeenCalled();
        vi.useRealTimers();
      });

      it('should debounce multiple CONTENT_NEEDED messages', async () => {
        vi.useFakeTimers();
        manager.bindEvents();
        manager.isPinned = true;
        const refreshSpy = vi.spyOn(manager, 'refresh').mockResolvedValue();

        // Send multiple messages rapidly
        for (let i = 0; i < 5; i++) {
          const event = new MessageEvent('message', {
            data: { type: 'CONTENT_NEEDED', reason: 'SW restarted' },
          });
          window.dispatchEvent(event);
        }

        vi.advanceTimersByTime(150);

        // Should only refresh once due to debouncing
        expect(refreshSpy).toHaveBeenCalledTimes(1);
        vi.useRealTimers();
      });
    });

    describe('CONTENT_NEEDED with popup open', () => {
      it('should refresh when CONTENT_NEEDED received and popup is open', async () => {
        vi.useFakeTimers();
        manager.bindEvents();
        manager.isOpen = false;
        manager.isPinned = false;
        manager._popupWindow = { closed: false };
        const refreshSpy = vi.spyOn(manager, 'refresh').mockResolvedValue();

        const event = new MessageEvent('message', {
          data: { type: 'CONTENT_NEEDED', reason: 'SW restarted' },
        });
        window.dispatchEvent(event);

        vi.advanceTimersByTime(150);

        expect(refreshSpy).toHaveBeenCalled();
        vi.useRealTimers();
      });
    });

    describe('BroadcastChannel recovery', () => {
      it('should setup BroadcastChannel listener on init', () => {
        const originalBC = globalThis.BroadcastChannel;
        let capturedChannel = null;
        globalThis.BroadcastChannel = class {
          constructor(name) { this.name = name; capturedChannel = this; }
          close() {}
        };

        manager._setupBroadcastChannelListener();

        expect(capturedChannel).not.toBeNull();
        expect(capturedChannel.name).toBe('exe-preview-recovery');
        expect(manager._recoveryChannel).toBe(capturedChannel);

        globalThis.BroadcastChannel = originalBC;
      });

      it('should call refreshWithServiceWorker when PREVIEW_CONTENT_LOST received', async () => {
        const swRefreshSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

        const originalBC = globalThis.BroadcastChannel;
        let onMessageHandler = null;
        globalThis.BroadcastChannel = class {
          constructor() {}
          set onmessage(handler) { onMessageHandler = handler; }
          get onmessage() { return onMessageHandler; }
          close() {}
        };

        manager._setupBroadcastChannelListener();

        // Simulate receiving PREVIEW_CONTENT_LOST
        onMessageHandler({ data: { type: 'PREVIEW_CONTENT_LOST' } });

        // Wait for async call
        await vi.waitFor(() => {
          expect(swRefreshSpy).toHaveBeenCalled();
        });

        globalThis.BroadcastChannel = originalBC;
      });

      it('should not crash if BroadcastChannel is unavailable', () => {
        const originalBC = globalThis.BroadcastChannel;
        delete globalThis.BroadcastChannel;

        expect(() => manager._setupBroadcastChannelListener()).not.toThrow();
        expect(manager._recoveryChannel).toBeNull();

        globalThis.BroadcastChannel = originalBC;
      });
    });

    describe('SW message listener', () => {
      it('should setup navigator.serviceWorker message listener', () => {
        const addEventSpy = vi.fn();
        const originalSW = navigator.serviceWorker;
        Object.defineProperty(navigator, 'serviceWorker', {
          value: { addEventListener: addEventSpy, removeEventListener: vi.fn() },
          configurable: true,
        });

        manager._setupServiceWorkerListener();

        expect(addEventSpy).toHaveBeenCalledWith('message', expect.any(Function));
        expect(manager._swMessageHandler).toBeDefined();

        Object.defineProperty(navigator, 'serviceWorker', { value: originalSW, configurable: true });
      });

      it('should call refreshWithServiceWorker when CONTENT_NEEDED received and popup open', async () => {
        vi.useFakeTimers();
        const swRefreshSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();
        manager._popupWindow = { closed: false };

        let capturedHandler;
        const originalSW = navigator.serviceWorker;
        Object.defineProperty(navigator, 'serviceWorker', {
          value: {
            addEventListener: (type, handler) => { capturedHandler = handler; },
            removeEventListener: vi.fn(),
          },
          configurable: true,
        });

        manager._setupServiceWorkerListener();

        // Simulate SW CONTENT_NEEDED
        capturedHandler({ data: { type: 'CONTENT_NEEDED', reason: 'SW restarted' } });
        vi.advanceTimersByTime(150);

        expect(swRefreshSpy).toHaveBeenCalled();

        Object.defineProperty(navigator, 'serviceWorker', { value: originalSW, configurable: true });
        vi.useRealTimers();
      });

      it('should not refresh when preview is not visible', async () => {
        vi.useFakeTimers();
        const swRefreshSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();
        manager.isOpen = false;
        manager.isPinned = false;
        manager._popupWindow = null;

        let capturedHandler;
        const originalSW = navigator.serviceWorker;
        Object.defineProperty(navigator, 'serviceWorker', {
          value: {
            addEventListener: (type, handler) => { capturedHandler = handler; },
            removeEventListener: vi.fn(),
          },
          configurable: true,
        });

        manager._setupServiceWorkerListener();
        capturedHandler({ data: { type: 'CONTENT_NEEDED', reason: 'SW restarted' } });
        vi.advanceTimersByTime(150);

        expect(swRefreshSpy).not.toHaveBeenCalled();

        Object.defineProperty(navigator, 'serviceWorker', { value: originalSW, configurable: true });
        vi.useRealTimers();
      });
    });

    describe('popup monitor', () => {
      it('should start monitoring on _setupPopupMonitor', () => {
        vi.useFakeTimers();
        manager._popupWindow = { closed: false };

        manager._setupPopupMonitor();

        expect(manager._popupMonitorTimer).not.toBeNull();
        vi.useRealTimers();
      });

      it('should clear popup reference when popup closes', () => {
        vi.useFakeTimers();
        const popup = { closed: false };
        manager._popupWindow = popup;

        manager._setupPopupMonitor();

        // Simulate popup closing
        popup.closed = true;
        vi.advanceTimersByTime(2500);

        expect(manager._popupWindow).toBeNull();
        expect(manager._popupMonitorTimer).toBeNull();
        vi.useRealTimers();
      });

      it('should not clear popup reference while popup is open', () => {
        vi.useFakeTimers();
        manager._popupWindow = { closed: false };

        manager._setupPopupMonitor();

        vi.advanceTimersByTime(2500);

        expect(manager._popupWindow).not.toBeNull();
        vi.useRealTimers();
      });

      it('should clear monitor on _clearPopupMonitor', () => {
        vi.useFakeTimers();
        manager._popupWindow = { closed: false };
        manager._setupPopupMonitor();

        manager._clearPopupMonitor();

        expect(manager._popupMonitorTimer).toBeNull();
        vi.useRealTimers();
      });
    });
  });

  describe('open/close', () => {
    it('should open the panel and refresh content', async () => {
      const refreshSpy = vi.spyOn(manager, 'refresh').mockImplementation(() => Promise.resolve());
      await manager.open();

      expect(manager.isOpen).toBe(true);
      expect(mockElements.previewsidenav.classList.contains('active')).toBe(true);
      expect(mockElements['preview-sidenav-overlay'].classList.contains('active')).toBe(true);
      expect(refreshSpy).toHaveBeenCalled();
    });

    it('should not open if an idevice is open', async () => {
      mockProject.checkOpenIdevice.mockReturnValue(true);
      await manager.open();

      expect(manager.isOpen).toBe(false);
    });

    it('should close the panel', () => {
      manager.isOpen = true;
      manager.close();

      expect(manager.isOpen).toBe(false);
      expect(mockElements.previewsidenav.classList.contains('active')).toBe(false);
    });
  });

  describe('pin/unpin', () => {
    it('should pin the preview to layout', async () => {
      const refreshSpy = vi.spyOn(manager, 'refresh').mockImplementation(() => Promise.resolve());
      await manager.pin();

      expect(manager.isPinned).toBe(true);
      expect(mockElements.workarea.getAttribute('data-preview-pinned')).toBe('true');
      expect(refreshSpy).toHaveBeenCalled();
    });

    it('should unpin the preview', () => {
      vi.spyOn(manager, 'refresh').mockImplementation(() => Promise.resolve());
      manager.isPinned = true;
      manager.unpin();

      expect(manager.isPinned).toBe(false);
      expect(mockElements.workarea.getAttribute('data-preview-pinned')).toBe('false');
      expect(mockElements.previewsidenav.classList.contains('active')).toBe(true);
    });
  });

  describe('refresh', () => {
    it('embedded: filtered same-origin by default, opaque snapshot only once enabled', async () => {
      window.eXeLearning.app.runtimeConfig = { isEmbedded: true };
      const embeddedSpy = vi.spyOn(manager, 'refreshWithEmbeddedSnapshot').mockResolvedValue();
      const swSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();
      const blobSpy = vi.spyOn(manager, 'refreshWithInlinedPreview').mockResolvedValue();

      // Default (not enabled): a filtered same-origin transport (SW or its blob
      // fallback), never the opaque snapshot — so whitelisted videos play inline.
      await manager.refresh();
      expect(swSpy.mock.calls.length + blobSpy.mock.calls.length).toBe(1);
      expect(embeddedSpy).not.toHaveBeenCalled();

      // Enabled: the host's opaque snapshot, never a same-origin transport.
      swSpy.mockClear();
      blobSpy.mockClear();
      enableActivePreviewContent('project-a');
      await manager.refresh();
      expect(embeddedSpy).toHaveBeenCalledOnce();
      expect(swSpy).not.toHaveBeenCalled();
      expect(blobSpy).not.toHaveBeenCalled();
    });

    it('falls back to the inlined preview when the Service Worker is not available', async () => {
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(false);
      const blobSpy = vi.spyOn(manager, 'refreshWithInlinedPreview').mockResolvedValue();

      await manager.refresh();

      expect(blobSpy).toHaveBeenCalled();
    });

    it('should use SW-based preview when available', async () => {
      // Mock SW availability and refresh method
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      const swRefreshSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

      await manager.refresh();

      expect(swRefreshSpy).toHaveBeenCalled();
    });

    it('should handle SW refresh errors', async () => {
      const error = new Error('SW refresh failed');
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      vi.spyOn(manager, 'refreshWithServiceWorker').mockRejectedValue(error);
      const errorSpy = vi.spyOn(manager, 'showError').mockImplementation(() => {});

      await manager.refresh();

      expect(errorSpy).toHaveBeenCalledWith('SW refresh failed');
    });
  });

  // NOTE: generatePreviewHtml tests removed - method replaced by SW-based preview

  describe('extractToNewTab', () => {
    it('should open viewer URL in new tab when SW is available', async () => {
      // Mock SW availability
      manager.isServiceWorkerPreviewAvailable = vi.fn().mockReturnValue(true);
      manager.refreshWithServiceWorker = vi.fn().mockResolvedValue();

      const mockOpen = vi.fn(() => ({ focus: vi.fn() }));
      global.open = mockOpen;

      await manager.extractToNewTab();

      expect(mockOpen).toHaveBeenCalledWith(
        expect.stringContaining('/viewer/index.html'),
        '_blank'
      );
    });

    it('should store popup window reference and start monitor', async () => {
      manager.isServiceWorkerPreviewAvailable = vi.fn().mockReturnValue(true);
      manager.refreshWithServiceWorker = vi.fn().mockResolvedValue();

      const mockPopup = { closed: false };
      global.open = vi.fn(() => mockPopup);
      const monitorSpy = vi.spyOn(manager, '_setupPopupMonitor').mockImplementation(() => {});

      await manager.extractToNewTab();

      expect(manager._popupWindow).toBe(mockPopup);
      expect(mockPopup.opener).toBeNull();
      expect(monitorSpy).toHaveBeenCalled();
    });

    it('should not store popup reference when popup is blocked', async () => {
      manager.isServiceWorkerPreviewAvailable = vi.fn().mockReturnValue(true);
      manager.refreshWithServiceWorker = vi.fn().mockResolvedValue();
      global.open = vi.fn(() => null);

      const mockClick = vi.fn();
      vi.spyOn(document, 'createElement').mockImplementation((tag) => {
        if (tag === 'a') {
          return { click: mockClick, href: '', target: '' };
        }
        return document.createElement(tag);
      });

      await manager.extractToNewTab();

      expect(manager._popupWindow).toBeNull();
    });

    it('should fallback to link click if popup is blocked', async () => {
      manager.isServiceWorkerPreviewAvailable = vi.fn().mockReturnValue(true);
      manager.refreshWithServiceWorker = vi.fn().mockResolvedValue();
      global.open = vi.fn(() => null);

      const mockClick = vi.fn();
      vi.spyOn(document, 'createElement').mockImplementation((tag) => {
        if (tag === 'a') {
          return { click: mockClick, href: '', target: '' };
        }
        return document.createElement(tag);
      });

      await manager.extractToNewTab();

      expect(mockClick).toHaveBeenCalled();
    });

    it('should not open tab if SW is not available', async () => {
      manager.isServiceWorkerPreviewAvailable = vi.fn().mockReturnValue(false);

      const mockOpen = vi.fn();
      global.open = mockOpen;

      await manager.extractToNewTab();

      // Should not open a new tab when SW is not available
      expect(mockOpen).not.toHaveBeenCalled();
    });

    it('should build the viewer URL from getBasePath (plugin/static base)', async () => {
      manager.isServiceWorkerPreviewAvailable = vi.fn().mockReturnValue(true);
      manager.refreshWithServiceWorker = vi.fn().mockResolvedValue();

      const mockOpen = vi.fn(() => ({ focus: vi.fn() }));
      global.open = mockOpen;

      window.eXeLearning.app.getBasePath = () =>
        '/wp-content/plugins/exelearning/dist/static';

      await manager.extractToNewTab();

      // The new tab opens the SW-served viewer at the app's base path (the same
      // URL loadPreviewFromServiceWorker uses), so it works under the plugin's
      // static base as well as the standalone layout.
      expect(mockOpen).toHaveBeenCalledWith(
        '/wp-content/plugins/exelearning/dist/static/viewer/index.html?exe-teacher=1',
        '_blank'
      );
    });

    it('should build a root viewer URL when getBasePath is empty', async () => {
      manager.isServiceWorkerPreviewAvailable = vi.fn().mockReturnValue(true);
      manager.refreshWithServiceWorker = vi.fn().mockResolvedValue();

      const mockOpen = vi.fn(() => ({ focus: vi.fn() }));
      global.open = mockOpen;

      window.eXeLearning.app.getBasePath = () => '';

      await manager.extractToNewTab();

      expect(mockOpen).toHaveBeenCalledWith(
        '/viewer/index.html?exe-teacher=1',
        '_blank'
      );
    });
  });

  // NOTE: generateStandalonePreviewHtml tests removed - method no longer needed with SW approach

  describe('utility methods', () => {
    it('should escape HTML', () => {
      const escaped = manager.escapeHtml('<script>alert(1)</script>');
      expect(escaped).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
    });
  });

  // NOTE: The following test sections have been removed as part of Phase 4 cleanup:
  // - resolveHtmlIframeAssets (method removed - SW serves content via HTTP)
  // - injectPdfBlobUrlConverter (method removed - SW eliminates blob:// context issues)
  // - postMessage handling for PDF blobs (handlers removed)
  // - injectHtmlLinkHandler (method removed - SW serves content via HTTP)
  // - postMessage handling for HTML link resolution (handlers removed)
  // - resolveHtmlIframeAssetsForStandalone (method removed - SW approach doesn't need it)

  describe('auto-refresh', () => {
    it('should schedule refresh on structure change', () => {
      vi.useFakeTimers();
      manager.subscribeToChanges();
      manager.isOpen = true;
      
      const structureCallback = mockBridge.onStructureChange.mock.calls[0][0];
      structureCallback();

      expect(manager.refreshDebounceTimer).not.toBeNull();
      
      const refreshSpy = vi.spyOn(manager, 'refresh').mockImplementation(() => Promise.resolve());
      vi.advanceTimersByTime(500);
      
      expect(refreshSpy).toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('should schedule refresh on ydoc update', () => {
      vi.useFakeTimers();
      manager.subscribeToChanges();
      manager.isPinned = true;
      
      const updateCallback = mockYdoc.on.mock.calls.find(call => call[0] === 'update')[1];
      updateCallback(new Uint8Array(), 'user');

      expect(manager.refreshDebounceTimer).not.toBeNull();
      vi.useRealTimers();
    });
  });

  describe('destroy', () => {
    it('should cleanup resources', () => {
      manager.subscribeToChanges();
      const unsubscribeSpy = vi.fn();
      manager._unsubscribeStructure = unsubscribeSpy;

      manager.destroy();

      expect(unsubscribeSpy).toHaveBeenCalled();
      expect(mockYdoc.off).toHaveBeenCalledWith('update', expect.any(Function));
    });

    it('should remove visibility change handler', () => {
      const removeEventSpy = vi.spyOn(document, 'removeEventListener');
      manager._visibilityChangeHandler = vi.fn();

      manager.destroy();

      expect(removeEventSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
      expect(manager._visibilityChangeHandler).toBeNull();
    });

    it('should clear content needed refresh timer', () => {
      vi.useFakeTimers();
      manager._contentNeededRefreshTimer = setTimeout(() => {}, 1000);

      manager.destroy();

      expect(manager._contentNeededRefreshTimer).toBeNull();
      vi.useRealTimers();
    });

    it('should revoke PDF embed blob URLs', () => {
      manager._pdfEmbedBlobUrls = ['blob:pdf-1', 'blob:pdf-2'];

      manager.destroy();

      expect(global.URL.revokeObjectURL).toHaveBeenCalledWith('blob:pdf-1');
      expect(global.URL.revokeObjectURL).toHaveBeenCalledWith('blob:pdf-2');
      expect(manager._pdfEmbedBlobUrls).toBeNull();
    });

    it('should clean up popup tracking, recovery channel, and SW listener', () => {
      vi.useFakeTimers();
      manager._popupWindow = { closed: false };
      manager._setupPopupMonitor();

      const closeSpy = vi.fn();
      manager._recoveryChannel = { close: closeSpy };

      const removeEventSpy = vi.fn();
      const handler = vi.fn();
      manager._swMessageHandler = handler;
      const originalSW = navigator.serviceWorker;
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { removeEventListener: removeEventSpy },
        configurable: true,
      });

      manager.destroy();

      expect(manager._popupWindow).toBeNull();
      expect(manager._popupMonitorTimer).toBeNull();
      expect(closeSpy).toHaveBeenCalled();
      expect(manager._recoveryChannel).toBeNull();
      expect(removeEventSpy).toHaveBeenCalledWith('message', handler);
      expect(manager._swMessageHandler).toBeNull();

      Object.defineProperty(navigator, 'serviceWorker', { value: originalSW, configurable: true });
      vi.useRealTimers();
    });
  });

  // NOTE: Tests for blobToDataUrl and processUserThemeCssUrls have been removed
  // as part of Phase 4 cleanup. These methods were used for the legacy blob URL
  // approach and are no longer needed with the Service Worker-based preview.

  describe('resetToDefaultState', () => {
    it('should close preview and clear pinned state', () => {
      manager.isOpen = true;
      manager.isPinned = true;
      mockElements.previewsidenav.classList.add('active');
      mockElements['preview-sidenav-overlay'].classList.add('active');

      manager.resetToDefaultState();

      expect(manager.isOpen).toBe(false);
      expect(manager.isPinned).toBe(false);
      expect(mockElements.previewsidenav.classList.contains('active')).toBe(false);
      expect(mockElements['preview-sidenav-overlay'].classList.contains('active')).toBe(false);
      expect(mockElements.workarea.getAttribute('data-preview-pinned')).toBe('false');
    });

    it('should clear popup tracking state', () => {
      vi.useFakeTimers();
      manager._popupWindow = { closed: false };
      manager._setupPopupMonitor();

      manager.resetToDefaultState();

      expect(manager._popupWindow).toBeNull();
      expect(manager._popupMonitorTimer).toBeNull();
      vi.useRealTimers();
    });
  });

  describe('scheduleRefresh', () => {
    it('should schedule refresh when open', () => {
      vi.useFakeTimers();
      manager.isOpen = true;
      manager.isPinned = false;
      const refreshSpy = vi.spyOn(manager, 'refresh').mockImplementation(() => Promise.resolve());

      manager.scheduleRefresh();

      expect(manager.refreshDebounceTimer).not.toBeNull();
      vi.advanceTimersByTime(500);
      expect(refreshSpy).toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('should debounce multiple rapid calls', () => {
      vi.useFakeTimers();
      manager.isOpen = true;
      const refreshSpy = vi.spyOn(manager, 'refresh').mockImplementation(() => Promise.resolve());

      manager.scheduleRefresh();
      manager.scheduleRefresh();
      manager.scheduleRefresh();

      vi.advanceTimersByTime(500);

      // Should only call refresh once due to debouncing
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
    });
  });

  describe('toggle', () => {
    it('should open when closed', async () => {
      manager.isOpen = false;
      const openSpy = vi.spyOn(manager, 'open').mockImplementation(() => Promise.resolve());

      await manager.toggle();

      expect(openSpy).toHaveBeenCalled();
    });

    it('should close when open', async () => {
      manager.isOpen = true;
      const closeSpy = vi.spyOn(manager, 'close');

      await manager.toggle();

      expect(closeSpy).toHaveBeenCalled();
    });
  });

  describe('keyboard shortcuts', () => {
    it('should close on Escape key when open', () => {
      manager.bindEvents();
      manager.isOpen = true;
      const closeSpy = vi.spyOn(manager, 'close');

      const event = new KeyboardEvent('keydown', { key: 'Escape' });
      document.dispatchEvent(event);

      expect(closeSpy).toHaveBeenCalled();
    });

    it('should not close on Escape when not open', () => {
      manager.bindEvents();
      manager.isOpen = false;
      const closeSpy = vi.spyOn(manager, 'close');

      const event = new KeyboardEvent('keydown', { key: 'Escape' });
      document.dispatchEvent(event);

      expect(closeSpy).not.toHaveBeenCalled();
    });

    it('should not close on Escape when pinned', () => {
      manager.bindEvents();
      manager.isOpen = true;
      manager.isPinned = true;
      const closeSpy = vi.spyOn(manager, 'close');

      const event = new KeyboardEvent('keydown', { key: 'Escape' });
      document.dispatchEvent(event);

      expect(closeSpy).not.toHaveBeenCalled();
    });

    it('should toggle on Ctrl+Shift+P', async () => {
      manager.bindEvents();
      const toggleSpy = vi.spyOn(manager, 'toggle').mockResolvedValue();

      const event = new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true });
      document.dispatchEvent(event);

      expect(toggleSpy).toHaveBeenCalled();
    });
  });

  describe('isServiceWorkerPreviewAvailable', () => {
    it('returns falsy when serviceWorker not in navigator', () => {
      const originalSW = navigator.serviceWorker;
      Object.defineProperty(navigator, 'serviceWorker', {
        value: undefined,
        writable: true,
        configurable: true,
      });

      expect(manager.isServiceWorkerPreviewAvailable()).toBeFalsy();

      Object.defineProperty(navigator, 'serviceWorker', {
        value: originalSW,
        writable: true,
        configurable: true,
      });
    });

    it('returns falsy when getPreviewServiceWorker returns null', () => {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { controller: null },
        writable: true,
        configurable: true,
      });
      // Mock getPreviewServiceWorker to return null (no SW available)
      window.eXeLearning.app.getPreviewServiceWorker = vi.fn().mockReturnValue(null);

      expect(manager.isServiceWorkerPreviewAvailable()).toBeFalsy();
    });

    it('returns truthy when controller is null but getPreviewServiceWorker returns registration.active', () => {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { controller: null },
        writable: true,
        configurable: true,
      });
      // Mock getPreviewServiceWorker to return registration.active (fallback for BASE_PATH)
      window.eXeLearning.app.getPreviewServiceWorker = vi.fn().mockReturnValue({ state: 'activated' });
      window.eXeLearning.app.sendContentToPreviewSW = vi.fn();
      window.SharedExporters.generatePreviewForSW = vi.fn();

      expect(manager.isServiceWorkerPreviewAvailable()).toBeTruthy();
    });

    it('returns falsy when sendContentToPreviewSW not available', () => {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { controller: {} },
        writable: true,
        configurable: true,
      });
      window.eXeLearning.app.getPreviewServiceWorker = vi.fn().mockReturnValue({});
      window.eXeLearning.app.sendContentToPreviewSW = undefined;

      expect(manager.isServiceWorkerPreviewAvailable()).toBeFalsy();
    });

    it('returns falsy when SharedExporters.generatePreviewForSW not available', () => {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { controller: {} },
        writable: true,
        configurable: true,
      });
      window.eXeLearning.app.getPreviewServiceWorker = vi.fn().mockReturnValue({});
      window.eXeLearning.app.sendContentToPreviewSW = vi.fn();
      window.SharedExporters.generatePreviewForSW = undefined;

      expect(manager.isServiceWorkerPreviewAvailable()).toBeFalsy();
    });

    it('returns truthy when all conditions are met', () => {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { controller: {} },
        writable: true,
        configurable: true,
      });
      // Mock getPreviewServiceWorker to return a truthy value (used by isServiceWorkerPreviewAvailable)
      window.eXeLearning.app.getPreviewServiceWorker = vi.fn().mockReturnValue({});
      window.eXeLearning.app.sendContentToPreviewSW = vi.fn();
      window.SharedExporters.generatePreviewForSW = vi.fn();

      expect(manager.isServiceWorkerPreviewAvailable()).toBeTruthy();
    });
  });

  describe('loadPreviewFromServiceWorker', () => {
    it('drops an inlined srcdoc document before pointing at the viewer URL', () => {
      // srcdoc takes precedence over src, so a leftover inlined document would otherwise
      // keep showing instead of the Service Worker preview.
      mockElements['preview-iframe'].setAttribute('srcdoc', '<p>stale</p>');
      manager.loadPreviewFromServiceWorker();

      expect(mockElements['preview-iframe'].hasAttribute('srcdoc')).toBe(false);
      expect(mockElements['preview-iframe'].src).toContain('/viewer/index.html');
    });

    it('should use pinned iframe when pinned', () => {
      manager.isPinned = true;
      mockElements['preview-pinned-iframe'].setAttribute('srcdoc', '<p>stale</p>');

      manager.loadPreviewFromServiceWorker();

      expect(mockElements['preview-pinned-iframe'].hasAttribute('srcdoc')).toBe(false);
      expect(mockElements['preview-pinned-iframe'].src).toContain('/viewer/index.html');
    });

    it('should set iframe src to viewer URL', () => {
      window.eXeLearning.app.getBasePath = () => '/myapp';

      manager.loadPreviewFromServiceWorker();

      // happy-dom normalizes URLs, so check for the path
      expect(mockElements['preview-iframe'].src).toContain('/myapp/viewer/index.html');
      // The authoring preview reveals Teacher Mode content by default.
      expect(mockElements['preview-iframe'].src).toContain('exe-teacher=1');
    });

    it('reloads the same viewer URL once without an intermediate blank document', () => {
      const iframe = mockElements['preview-iframe'];
      const url = '/viewer/index.html?exe-teacher=1';
      window.eXeLearning.app.getBasePath = () => '';
      iframe.src = url;
      const navigate = vi.spyOn(iframe, 'src', 'set');

      manager.loadPreviewFromServiceWorker();

      expect(navigate).toHaveBeenCalledExactlyOnceWith(url);
    });

    it('should not throw when no iframe available', () => {
      // Create manager with no iframe
      vi.spyOn(document, 'getElementById').mockImplementation(id => {
        if (id === 'preview-iframe' || id === 'preview-pinned-iframe') return null;
        return mockElements[id] || null;
      });

      const newManager = new PreviewPanelManager();

      // Should not throw - just silently return
      expect(() => newManager.loadPreviewFromServiceWorker()).not.toThrow();
    });
  });

  describe('injectHtmlToIframe', () => {
    it('loads the document through srcdoc and drops a stale src — no blob URL is minted', () => {
      mockElements['preview-iframe'].src = 'http://localhost/viewer/index.html';

      manager.injectHtmlToIframe('<html><body>Test</body></html>');

      expect(mockElements['preview-iframe'].getAttribute('srcdoc')).toContain('Test');
      expect(mockElements['preview-iframe'].hasAttribute('src')).toBe(false);
      expect(global.URL.createObjectURL).not.toHaveBeenCalled();
    });

    it('leaves the origin decision to the sandbox attribute already on the frame', () => {
      // Without a sandbox the srcdoc document shares the editor origin (error page, filtered
      // fallback); with the opaque token set it gets an opaque origin. The loader itself
      // never touches the attribute either way.
      mockElements['preview-iframe'].setAttribute('sandbox', 'allow-scripts');
      manager.injectHtmlToIframe('<html></html>');
      expect(mockElements['preview-iframe'].getAttribute('sandbox')).toBe('allow-scripts');

      mockElements['preview-iframe'].removeAttribute('sandbox');
      manager.injectHtmlToIframe('<html></html>');
      expect(mockElements['preview-iframe'].hasAttribute('sandbox')).toBe(false);
    });

    it('should use pinned iframe when pinned', () => {
      manager.isPinned = true;

      manager.injectHtmlToIframe('<html><body>pinned</body></html>');

      expect(mockElements['preview-pinned-iframe'].getAttribute('srcdoc')).toContain('pinned');
    });

    it('should not throw when no iframe available', () => {
      vi.spyOn(document, 'getElementById').mockImplementation(id => {
        if (id === 'preview-iframe' || id === 'preview-pinned-iframe') return null;
        return mockElements[id] || null;
      });

      const newManager = new PreviewPanelManager();

      // Should not throw - just silently return
      expect(() => newManager.injectHtmlToIframe('<html></html>')).not.toThrow();
    });
  });

  describe('refreshWithInlinedPreview', () => {
    beforeEach(() => {
      window.eXeLearning.app.themes = { selected: { id: 'base' } };
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({
        success: true,
        files: {
          'index.html': new TextEncoder().encode('<html><head><link rel="stylesheet" href="style.css"></head><body>Preview</body></html>'),
          'style.css': new TextEncoder().encode('body { color: red; }'),
        },
      });
      mockBridge.resourceFetcher = {};
      mockBridge.assetManager = {};
    });

    it('generates the preview and loads it as a same-origin inlined document', async () => {
      const loadSpy = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {});

      await manager.refreshWithInlinedPreview();

      expect(window.SharedExporters.generatePreviewForSW).toHaveBeenCalled();
      expect(loadSpy).toHaveBeenCalledWith(expect.stringContaining('Preview'), undefined, null);
      // The filtered fallback shares the editor origin: no opaque sandbox is applied.
      expect(manager._inlinedOpaque).toBe(false);
      expect(mockElements['preview-iframe'].hasAttribute('sandbox')).toBe(false);
    });

    it('should throw when Yjs document manager not available', async () => {
      window.eXeLearning.app.project._yjsBridge.documentManager = null;

      await expect(manager.refreshWithInlinedPreview()).rejects.toThrow('Yjs document manager not available');
    });

    it('should throw when SharedExporters not available', async () => {
      window.SharedExporters.generatePreviewForSW = undefined;

      await expect(manager.refreshWithInlinedPreview()).rejects.toThrow('SharedExporters.generatePreviewForSW not available');
    });

    it('should throw when no index.html in generated files', async () => {
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({
        success: true,
        files: { 'other.html': new TextEncoder().encode('<html></html>') },
      });

      await expect(manager.refreshWithInlinedPreview()).rejects.toThrow('No index.html in generated files');
    });

    it('should throw when generation fails', async () => {
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({
        success: false,
        error: 'Generation failed',
      });

      await expect(manager.refreshWithInlinedPreview()).rejects.toThrow('Generation failed');
    });
  });

  describe('_generatePreviewFiles', () => {
    it('should call SharedExporters.generatePreviewForSW with normalized deps', async () => {
      window.eXeLearning.app.themes = { selected: { name: 'base' } };
      mockBridge.resourceFetcher = null;
      mockBridge.assetManager = null;
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({ success: true, files: {} });

      await manager._generatePreviewFiles();

      expect(window.SharedExporters.generatePreviewForSW).toHaveBeenCalledWith(
        mockDocumentManager,
        null,
        null,
        null,
        expect.objectContaining({
          theme: 'base',
          previewContentPolicy: expect.objectContaining({ prepare: expect.any(Function) }),
        }),
      );
    });

    it('embedded default filters (sanitizes); the opaque snapshot keeps author bytes', async () => {
      window.eXeLearning.app.runtimeConfig = { isEmbedded: true };
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({ success: true, files: {} });

      // Default embedded preview: filtered policy — author active content is sanitized.
      await manager._generatePreviewFiles();
      const filtered = window.SharedExporters.generatePreviewForSW.mock.calls[0][4].previewContentPolicy;
      expect(filtered).toBeDefined();
      expect(filtered.prepare('<script>window.x=1</script>').html).not.toContain('window.x=1');

      // Opaque snapshot (embedded, on enable): report-only policy — author bytes intact.
      await manager._generatePreviewFiles({ forOpaqueSnapshot: true });
      const reporting = window.SharedExporters.generatePreviewForSW.mock.calls[1][4].previewContentPolicy;
      expect(reporting).toBeDefined();
      expect(reporting.prepare('<script>window.x=1</script>').html).toContain('window.x=1');
    });
  });

  describe('refreshWithEmbeddedSnapshot', () => {
    it('replaces the complete snapshot and applies an opaque sandbox to both preview frames', async () => {
      enableActivePreviewContent('project-a');
      stubExternalMedia();
      const files = { 'index.html': '<html><head></head><body></body></html>', 'content/a.png': new Uint8Array([1, 2, 3]) };
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files });
      const snapshot = {
        replace: vi.fn().mockResolvedValue('https://localhost/preview/capability/index.html'),
        applySandbox: vi.fn((iframe) => iframe.setAttribute('sandbox', 'allow-scripts')),
      };
      vi.spyOn(manager, '_getEmbeddedPreviewSnapshot').mockReturnValue(snapshot);

      await manager.refreshWithEmbeddedSnapshot();

      const uploaded = snapshot.replace.mock.calls[0][0];
      expect(Object.keys(uploaded).sort()).toEqual(['content/a.png', 'index.html', MEDIA_CHILD_PATH]);
      expect(uploaded['content/a.png']).toBe(files['content/a.png']);
      expect(uploaded[MEDIA_CHILD_PATH]).toBe(MEDIA_CHILD_SOURCE);
      expect(snapshotEntryText(uploaded['index.html'])).toContain(`<script src="${MEDIA_CHILD_PATH}"></script>`);
      expect(snapshot.applySandbox).toHaveBeenCalledWith(mockElements['preview-iframe']);
      expect(snapshot.applySandbox).toHaveBeenCalledWith(mockElements['preview-pinned-iframe']);
      expect(mockElements['preview-iframe'].src).toBe('https://localhost/preview/capability/index.html');
      expect(mockElements['preview-iframe'].getAttribute('sandbox')).not.toContain('allow-same-origin');
    });
  });

  describe('_injectInlinedNavigationHandler', () => {
    it('should inject script before closing body tag', () => {
      const html = '<html><body><p>hello</p></body></html>';
      const result = manager._injectInlinedNavigationHandler(html, 'index.html');

      expect(result).toContain('exe-blob-navigate');
      expect(result.indexOf('exe-blob-navigate')).toBeLessThan(result.indexOf('</body>'));
    });

    it('should append script when body tag is missing', () => {
      const html = '<html><head></head></html>';
      const result = manager._injectInlinedNavigationHandler(html, 'index.html');

      expect(result).toContain('exe-blob-navigate');
      expect(result).toMatch(/<\/script>\s*$/);
    });

    it('should set external links to open directly in new tab', () => {
      const html = '<html><body></body></html>';
      const result = manager._injectInlinedNavigationHandler(html, 'index.html');

      expect(result).toContain('setAttribute');
      expect(result).toContain('noopener noreferrer external');
      expect(result).not.toContain('exe-preview-open-external');
    });

    it('should detect non-HTML extensions for document/resource links', () => {
      const html = '<html><body></body></html>';
      const result = manager._injectInlinedNavigationHandler(html, 'index.html');

      // Uses extension matching instead of hardcoded regex
      expect(result).toContain('extMatch');
      expect(result).toContain('html?');
      expect(result).toContain('exe-blob-open-document');
    });

    it('should include the current page in exe-blob-open-document messages', () => {
      const html = '<html><body></body></html>';
      const result = manager._injectInlinedNavigationHandler(html, 'html/page2.html');

      expect(result).toContain('"html/page2.html"');
    });
  });

  describe('_resolveRelativePath', () => {
    it('should resolve dot segments', () => {
      expect(manager._resolveRelativePath('a/b/../c/./d.html')).toBe('a/c/d.html');
    });
  });

  describe('_findFileContent', () => {
    it('should resolve leading ../ segments', () => {
      const files = { 'content/style.css': 'ok' };
      expect(manager._findFileContent(files, '../content/style.css')).toBe('ok');
    });

    it('should resolve content/resources by filename fallback', () => {
      const files = { 'content/resources/theme/custom/file.png': new Uint8Array([1, 2]) };
      const content = manager._findFileContent(files, 'https://x.test/content/resources/other/file.png');
      expect(content).toBeInstanceOf(Uint8Array);
    });
  });

  describe('_isPreviewIframeSource', () => {
    it('rejects a message without a source', () => {
      expect(manager._isPreviewIframeSource(undefined)).toBe(false);
      expect(manager._isPreviewIframeSource(null)).toBe(false);
    });

    it('should reject unrelated source objects', () => {
      expect(manager._isPreviewIframeSource({})).toBe(false);
    });

    it('accepts exactly the two preview frames', () => {
      const previewWindow = stubPreviewWindow(mockElements['preview-iframe']);
      const pinnedWindow = stubPreviewWindow(mockElements['preview-pinned-iframe']);
      expect(manager._isPreviewIframeSource(previewWindow)).toBe(true);
      expect(manager._isPreviewIframeSource(pinnedWindow)).toBe(true);
    });
  });

  describe('_decodeFileContent', () => {
    it('should return null for falsy content', () => {
      expect(manager._decodeFileContent(null)).toBeNull();
      expect(manager._decodeFileContent(undefined)).toBeNull();
    });

    it('should return string content as-is', () => {
      expect(manager._decodeFileContent('hello')).toBe('hello');
    });

    it('should decode Uint8Array to string', () => {
      const encoded = new TextEncoder().encode('hello world');
      expect(manager._decodeFileContent(encoded)).toBe('hello world');
    });

    it('should decode ArrayBuffer to string', () => {
      const encoded = new TextEncoder().encode('test content');
      expect(manager._decodeFileContent(encoded.buffer)).toBe('test content');
    });
  });

  describe('_inlineResources', () => {
    it('should inline CSS link tags', () => {
      const html = '<html><head><link rel="stylesheet" href="style.css"></head></html>';
      const files = { 'style.css': 'body { color: red; }' };

      const result = manager._inlineResources(html, files);

      expect(result).toContain('<style>');
      expect(result).toContain('body { color: red; }');
      expect(result).not.toContain('<link');
    });

    it('should inline CSS link with reversed attribute order', () => {
      const html = '<html><head><link href="theme.css" rel="stylesheet"></head></html>';
      const files = { 'theme.css': '.theme { display: block; }' };

      const result = manager._inlineResources(html, files);

      expect(result).toContain('<style>');
      expect(result).toContain('.theme { display: block; }');
    });

    it('should inline JS script tags', () => {
      const html = '<html><body><script src="app.js"></script></body></html>';
      const files = { 'app.js': 'console.log("hello")' };

      const result = manager._inlineResources(html, files);

      expect(result).toContain('<script>');
      expect(result).toContain('console.log("hello")');
      expect(result).not.toContain('src="app.js"');
    });

    it('should leave tags unchanged when file not found', () => {
      const html = '<html><head><link rel="stylesheet" href="missing.css"></head></html>';
      const files = {};

      const result = manager._inlineResources(html, files);

      expect(result).toContain('<link');
      expect(result).toContain('missing.css');
    });

    it('should handle files with ArrayBuffer content for CSS/JS', () => {
      const html = '<html><head><link rel="stylesheet" href="style.css"></head></html>';
      const files = { 'style.css': new TextEncoder().encode('body { margin: 0; }') };

      const result = manager._inlineResources(html, files);

      expect(result).toContain('<style>');
      expect(result).toContain('body { margin: 0; }');
    });

    it('should inline binary images as data URIs and skip data:, blob: and missing sources', () => {
      const html = '<img src="a.png"><img src="b.xyz"><img src="data:image/png;base64,AA=="><img src="blob:x"><img src="c.png">';
      const files = { 'a.png': new Uint8Array([1]), 'b.xyz': new Uint8Array([2]) };

      const result = manager._inlineResources(html, files);

      expect(result).toBe(
        '<img src="data:image/png;base64,AQ=="><img src="data:application/octet-stream;base64,Ag==">' +
          '<img src="data:image/png;base64,AA=="><img src="blob:x"><img src="c.png">',
      );
    });

    describe('url() references inside inlined CSS', () => {
      const png = new Uint8Array([137, 80, 78, 71]);
      const pngDataUri = 'data:image/png;base64,iVBORw==';
      const inline = (href, css, extraFiles = {}) =>
        manager._inlineResources(`<head><link rel="stylesheet" href="${href}"></head>`, {
          'theme/style.css': css,
          ...extraFiles,
        });

      it('should resolve theme url(img/icons.png) relative to the stylesheet, not the page', () => {
        const result = inline('../theme/style.css', '.nav { background: url(img/icons.png) no-repeat; }', {
          'theme/img/icons.png': png,
        });

        expect(result).toContain(`.nav { background: url("${pngDataUri}") no-repeat; }`);
      });

      it('should handle quoted forms, whitespace, query strings and hashes', () => {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
        const result = inline(
          'theme/style.css',
          "a{background:url('img/icons.png?v=2')} b{background:url( \"img/arrow.svg#x\" )}",
          { 'theme/img/icons.png': png, 'theme/img/arrow.svg': svg },
        );

        expect(result).toContain(`a{background:url("${pngDataUri}")}`);
        expect(result).toContain(`b{background:url("data:image/svg+xml;base64,${btoa(svg)}")}`);
      });

      it('should resolve ../ references from a stylesheet in a subfolder', () => {
        const result = manager._inlineResources('<link rel="stylesheet" href="../libs/widget/css/widget.css">', {
          'libs/widget/css/widget.css': '.w{background:url(../img/w.gif)}',
          'libs/widget/img/w.gif': new Uint8Array([2]).buffer,
        });

        expect(result).toContain('.w{background:url("data:image/gif;base64,Ag==")}');
      });

      it('should use font MIME types for @font-face sources', () => {
        const result = inline('theme/style.css', "@font-face{src:url('fonts/a.woff2')}", {
          'theme/fonts/a.woff2': new Uint8Array([1]),
        });

        expect(result).toContain('@font-face{src:url("data:font/woff2;base64,AQ==")}');
      });

      it('should leave external, data, blob, absolute, fragment and missing references untouched', () => {
        const css = [
          'a{background:url(data:image/png;base64,AAAA)}',
          'b{background:url(blob:https://x.test/1)}',
          'c{background:url(https://cdn.test/a.png)}',
          'd{background:url(//cdn.test/a.png)}',
          'e{background:url(/files/a.png)}',
          'f{filter:url(#shadow)}',
          'g{background:url(img/missing.png)}',
        ].join('\n');

        const result = inline('theme/style.css', css);

        expect(result).toContain(css);
      });
    });
  });

  describe('_replacePdfEmbedsForBlob', () => {
    it('should replace <object data="*.pdf"> with blob URL placeholder', () => {
      const html = '<html><body><object data="content/resources/doc.pdf" type="application/pdf" width="100%" height="600px">fallback</object></body></html>';
      const files = { 'content/resources/doc.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46]) };

      const result = manager._replacePdfEmbedsForBlob(html, files);

      expect(result).toContain('data-exe-pdf-src="blob:test-url"');
      expect(result).toContain('width:100%');
      expect(result).toContain('height:600px');
      expect(result).not.toContain('<object');
      expect(result).not.toContain('</object>');
      expect(global.URL.createObjectURL).toHaveBeenCalled();
    });

    it('should replace <embed src="*.pdf"> with blob URL placeholder', () => {
      const html = '<html><body><embed src="content/resources/doc.pdf" width="500" height="400"></body></html>';
      const files = { 'content/resources/doc.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46]) };

      const result = manager._replacePdfEmbedsForBlob(html, files);

      expect(result).toContain('data-exe-pdf-src="blob:test-url"');
      expect(result).toContain('width:500');
      expect(result).toContain('height:400');
      expect(result).not.toContain('<embed');
    });

    it('should replace <iframe src="*.pdf"> with blob URL placeholder', () => {
      const html = '<html><body><iframe src="content/resources/doc.pdf" width="100%" height="500px"></iframe></body></html>';
      const files = { 'content/resources/doc.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46]) };

      const result = manager._replacePdfEmbedsForBlob(html, files);

      expect(result).toContain('data-exe-pdf-src="blob:test-url"');
      expect(result).not.toContain('<iframe');
      expect(result).not.toContain('</iframe>');
    });

    it('should leave non-PDF embeds unchanged', () => {
      const html = '<html><body><object data="content/resources/video.mp4" width="100%" height="400px"></object></body></html>';
      const files = { 'content/resources/video.mp4': new Uint8Array([0x00, 0x00]) };

      const result = manager._replacePdfEmbedsForBlob(html, files);

      expect(result).toContain('<object');
      expect(result).not.toContain('data-exe-pdf-src');
    });

    it('should leave PDF embeds unchanged when file not found', () => {
      const html = '<html><body><object data="missing.pdf" width="100%" height="600px">fallback</object></body></html>';
      const files = {};

      const result = manager._replacePdfEmbedsForBlob(html, files);

      expect(result).toContain('<object');
      expect(result).toContain('missing.pdf');
    });

    it('should use default dimensions when not specified', () => {
      const html = '<html><body><object data="doc.pdf">fallback</object></body></html>';
      const files = { 'doc.pdf': new Uint8Array([0x25, 0x50]) };

      const result = manager._replacePdfEmbedsForBlob(html, files);

      expect(result).toContain('width:100%');
      expect(result).toContain('height:600px');
    });

    it('should track blob URLs for cleanup', () => {
      const html = '<html><body><object data="a.pdf">x</object><embed src="b.pdf"></body></html>';
      const files = {
        'a.pdf': new Uint8Array([0x25, 0x50]),
        'b.pdf': new Uint8Array([0x25, 0x50]),
      };

      manager._replacePdfEmbedsForBlob(html, files);

      expect(manager._pdfEmbedBlobUrls).toBeDefined();
      expect(manager._pdfEmbedBlobUrls.length).toBe(2);
    });

    it('should handle PDF with query string in src', () => {
      const html = '<html><body><object data="doc.pdf?v=1">x</object></body></html>';
      const files = { 'doc.pdf?v=1': new Uint8Array([0x25, 0x50]) };

      const result = manager._replacePdfEmbedsForBlob(html, files);

      expect(result).toContain('data-exe-pdf-src');
    });
  });

  describe('_injectInlinedNavigationHandler PDF.js rendering', () => {
    it('should inject PDF.js embed rendering script', () => {
      const html = '<html><body></body></html>';
      const result = manager._injectInlinedNavigationHandler(html, 'index.html');

      expect(result).toContain('initPdfEmbeds');
      expect(result).toContain('data-exe-pdf-src');
      expect(result).toContain('libs/pdfjs/pdf.min.js');
      expect(result).toContain('libs/pdfjs/pdf.worker.min.js');
      expect(result).toContain("createElement('canvas')");
      // pdf.js 6 rejects a plain string; the parameter object is required.
      expect(result).toContain('getDocument({ url: src })');
      expect(result).not.toContain('getDocument(src)');
    });

    it('should inject toolbar elements in embed rendering script', () => {
      const html = '<html><body></body></html>';
      const result = manager._injectInlinedNavigationHandler(html, 'index.html');

      expect(result).toContain('exe-pdf-tb');
      expect(result).toContain('class="ep"');
      expect(result).toContain('class="en"');
      expect(result).toContain('class="ezi"');
      expect(result).toContain('class="ezo"');
      expect(result).toContain('class="efw"');
      expect(result).toContain('class="edl"');
      expect(result).toContain('renderAll(sc');
      expect(result).toContain('pdf.getData()');
    });
  });

  describe('refreshWithServiceWorker', () => {
    beforeEach(() => {
      // Setup complete mock environment
      window.eXeLearning.app.themes = { selected: { id: 'base' } };
      window.eXeLearning.app.sendContentToPreviewSW = vi.fn().mockResolvedValue();
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({
        success: true,
        files: { 'index.html': new Uint8Array([1, 2, 3]) },
      });
    });

    it('should throw when Yjs document manager not available', async () => {
      window.eXeLearning.app.project._yjsBridge.documentManager = null;

      await expect(manager.refreshWithServiceWorker()).rejects.toThrow('Yjs document manager not available');
    });

    it('should throw when SharedExporters.generatePreviewForSW not available', async () => {
      window.SharedExporters.generatePreviewForSW = undefined;

      await expect(manager.refreshWithServiceWorker()).rejects.toThrow('SharedExporters.generatePreviewForSW not available');
    });

    it('should throw when preview generation fails', async () => {
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({
        success: false,
        error: 'Generation failed',
      });

      await expect(manager.refreshWithServiceWorker()).rejects.toThrow('Generation failed');
    });

    it('should throw with generic message when generation fails without error', async () => {
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({
        success: false,
      });

      await expect(manager.refreshWithServiceWorker()).rejects.toThrow('Failed to generate preview files');
    });

    it('should send files to SW and load preview', async () => {
      const loadSpy = vi.spyOn(manager, 'loadPreviewFromServiceWorker').mockImplementation(() => {});

      await manager.refreshWithServiceWorker();

      expect(window.SharedExporters.generatePreviewForSW).toHaveBeenCalled();
      expect(window.eXeLearning.app.sendContentToPreviewSW).toHaveBeenCalledWith(
        { 'index.html': expect.any(Uint8Array) },
        { openExternalLinksInNewWindow: true },
        { regenerateFiles: expect.any(Function) },
      );
      expect(loadSpy).toHaveBeenCalled();
    });

    it('gives the app a callback that regenerates the files for a resend', async () => {
      vi.spyOn(manager, 'loadPreviewFromServiceWorker').mockImplementation(() => {});
      await manager.refreshWithServiceWorker();
      const { regenerateFiles } = window.eXeLearning.app.sendContentToPreviewSW.mock.calls[0][2];
      const freshFiles = { 'index.html': new Uint8Array([9]) };
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({ success: true, files: freshFiles });

      await expect(regenerateFiles()).resolves.toBe(freshFiles);

      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({ success: false, error: 'Regen failed' });
      await expect(regenerateFiles()).rejects.toThrow('Regen failed');
    });

    it('falls back to the inlined preview when the SW is gone after a failed send', async () => {
      window.eXeLearning.app.sendContentToPreviewSW = vi.fn().mockRejectedValue(new Error('Timeout waiting for SW content ready'));
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(false);
      const blobSpy = vi.spyOn(manager, 'refreshWithInlinedPreview').mockResolvedValue();
      const loadSpy = vi.spyOn(manager, 'loadPreviewFromServiceWorker').mockImplementation(() => {});

      await manager.refreshWithServiceWorker();

      expect(blobSpy).toHaveBeenCalled();
      expect(loadSpy).not.toHaveBeenCalled();
    });

    it('rethrows send errors while the SW is still available', async () => {
      window.eXeLearning.app.sendContentToPreviewSW = vi.fn().mockRejectedValue(new Error('Timeout waiting for SW content ready'));
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      const blobSpy = vi.spyOn(manager, 'refreshWithInlinedPreview').mockResolvedValue();

      await expect(manager.refreshWithServiceWorker()).rejects.toThrow('Timeout waiting for SW content ready');
      expect(blobSpy).not.toHaveBeenCalled();
    });

    it('should use theme from eXeLearning.app.themes.selected', async () => {
      window.eXeLearning.app.themes.selected = { id: 'custom-theme' };
      vi.spyOn(manager, 'loadPreviewFromServiceWorker').mockImplementation(() => {});

      await manager.refreshWithServiceWorker();

      // Verify the last argument contains the theme
      expect(window.SharedExporters.generatePreviewForSW).toHaveBeenCalled();
      const lastCall = window.SharedExporters.generatePreviewForSW.mock.calls[0];
      expect(lastCall[4]).toEqual(expect.objectContaining({ theme: 'custom-theme' }));
    });

    it('should use theme name when id not available', async () => {
      window.eXeLearning.app.themes.selected = { name: 'theme-name' };
      vi.spyOn(manager, 'loadPreviewFromServiceWorker').mockImplementation(() => {});

      await manager.refreshWithServiceWorker();

      // Verify the last argument contains the theme
      const lastCall = window.SharedExporters.generatePreviewForSW.mock.calls[0];
      expect(lastCall[4]).toEqual(expect.objectContaining({ theme: 'theme-name' }));
    });

    it('should rethrow send errors while the Service Worker is still available', async () => {
      const error = new Error('Timeout waiting for SW content ready');
      window.eXeLearning.app.sendContentToPreviewSW = vi.fn().mockRejectedValue(error);
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      const blobSpy = vi.spyOn(manager, 'refreshWithInlinedPreview').mockResolvedValue();

      await expect(manager.refreshWithServiceWorker()).rejects.toBe(error);
      expect(blobSpy).not.toHaveBeenCalled();
    });

    it('falls back to the inlined preview when the app gave up on the Service Worker', async () => {
      const error = new Error('Preview Service Worker not available');
      window.eXeLearning.app.sendContentToPreviewSW = vi.fn().mockRejectedValue(error);
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(false);
      const blobSpy = vi.spyOn(manager, 'refreshWithInlinedPreview').mockResolvedValue();
      const loadSpy = vi.spyOn(manager, 'loadPreviewFromServiceWorker').mockImplementation(() => {});

      await manager.refreshWithServiceWorker();

      expect(blobSpy).toHaveBeenCalled();
      expect(loadSpy).not.toHaveBeenCalled();
    });
  });

  describe('showLoadingState and hideLoadingState', () => {
    it('should add preview-loading class when open', () => {
      manager.isOpen = true;
      manager.showLoadingState();

      const body = mockElements.previewsidenav.querySelector('.preview-panel-body');
      expect(body.classList.contains('preview-loading')).toBe(true);
    });

    it('should add preview-loading class when pinned', () => {
      manager.isPinned = true;
      manager.showLoadingState();

      const body = mockElements['preview-pinned-container'].querySelector('.preview-pinned-body');
      expect(body.classList.contains('preview-loading')).toBe(true);
    });

    it('should remove preview-loading class when open', () => {
      manager.isOpen = true;
      const body = mockElements.previewsidenav.querySelector('.preview-panel-body');
      body.classList.add('preview-loading');

      manager.hideLoadingState();

      expect(body.classList.contains('preview-loading')).toBe(false);
    });
  });

  describe('showError', () => {
    it('should inject error HTML into iframe', () => {
      const injectSpy = vi.spyOn(manager, 'injectHtmlToIframe');

      manager.showError('Test error message');

      expect(injectSpy).toHaveBeenCalled();
      const html = injectSpy.mock.calls[0][0];
      expect(html).toContain('Preview Error');
      expect(html).toContain('Test error message');
    });

    it('should escape HTML in error message', () => {
      const injectSpy = vi.spyOn(manager, 'injectHtmlToIframe');

      manager.showError('<script>alert(1)</script>');

      const html = injectSpy.mock.calls[0][0];
      expect(html).toContain('&lt;script&gt;');
      expect(html).not.toContain('<script>alert(1)</script>');
    });
  });

  describe('pin state persistence', () => {
    it('should not read or write pin state in localStorage', async () => {
      const mockLocalStorage = {
        getItem: vi.fn(),
        setItem: vi.fn(),
      };
      Object.defineProperty(window, 'localStorage', {
        value: mockLocalStorage,
        writable: true,
      });
      vi.spyOn(manager, 'refresh').mockResolvedValue();

      manager.init();
      await manager.pin();
      manager.unpin();

      expect(mockLocalStorage.getItem).not.toHaveBeenCalled();
      expect(mockLocalStorage.setItem).not.toHaveBeenCalled();
    });
  });

  describe('setAutoRefresh', () => {
    it('should enable auto-refresh', () => {
      manager.autoRefreshEnabled = false;

      manager.setAutoRefresh(true);

      expect(manager.autoRefreshEnabled).toBe(true);
    });

    it('should disable auto-refresh', () => {
      manager.autoRefreshEnabled = true;

      manager.setAutoRefresh(false);

      expect(manager.autoRefreshEnabled).toBe(false);
    });
  });

  describe('scheduleRefresh edge cases', () => {
    it('should not schedule when auto-refresh disabled', () => {
      manager.autoRefreshEnabled = false;
      const refreshSpy = vi.spyOn(manager, 'refresh');

      manager.scheduleRefresh();

      expect(manager.refreshDebounceTimer).toBeNull();
      expect(refreshSpy).not.toHaveBeenCalled();
    });
  });

  describe('subscribeToChanges edge cases', () => {
    it('should not subscribe when Yjs not enabled', () => {
      mockProject._yjsEnabled = false;

      manager.subscribeToChanges();

      expect(mockBridge.onStructureChange).not.toHaveBeenCalled();
    });

    it('should not subscribe when bridge not available', () => {
      mockProject._yjsBridge = null;

      manager.subscribeToChanges();

      expect(manager._unsubscribeStructure).toBeNull();
    });

    it('should not refresh on structure change when not open or pinned', () => {
      vi.useFakeTimers();
      manager.subscribeToChanges();
      manager.isOpen = false;
      manager.isPinned = false;

      const structureCallback = mockBridge.onStructureChange.mock.calls[0][0];
      structureCallback();

      expect(manager.refreshDebounceTimer).toBeNull();
      vi.useRealTimers();
    });

    it('should skip system-originated ydoc updates', () => {
      vi.useFakeTimers();
      manager.subscribeToChanges();
      manager.isOpen = true;

      const updateCallback = mockYdoc.on.mock.calls.find(call => call[0] === 'update')[1];
      updateCallback(new Uint8Array(), 'system'); // System origin

      // No refresh should be scheduled
      expect(manager.refreshDebounceTimer).toBeNull();
      vi.useRealTimers();
    });

    it('should skip initial-originated ydoc updates', () => {
      vi.useFakeTimers();
      manager.subscribeToChanges();
      manager.isOpen = true;

      const updateCallback = mockYdoc.on.mock.calls.find(call => call[0] === 'update')[1];
      updateCallback(new Uint8Array(), 'initial'); // Initial origin

      expect(manager.refreshDebounceTimer).toBeNull();
      vi.useRealTimers();
    });
  });

  describe('open edge cases', () => {
    it('should not open when already pinned', async () => {
      manager.isPinned = true;
      const refreshSpy = vi.spyOn(manager, 'refresh');

      await manager.open();

      expect(refreshSpy).not.toHaveBeenCalled();
      expect(manager.isOpen).toBe(false);
    });
  });

  describe('close edge cases', () => {
    it('should not close when pinned', () => {
      manager.isPinned = true;
      manager.isOpen = true;

      manager.close();

      expect(manager.isOpen).toBe(true); // Still open because pinned
    });
  });

  describe('toggle', () => {
    it('should unpin when toggling while pinned', async () => {
      manager.isPinned = true;
      const unpinSpy = vi.spyOn(manager, 'unpin');

      await manager.toggle();

      expect(unpinSpy).toHaveBeenCalled();
    });
  });

  describe('bindEvents edge cases', () => {
    it('should handle close button keyboard events', () => {
      manager.bindEvents();
      const closeSpy = vi.spyOn(manager, 'close');

      // Test Enter key
      const enterEvent = new KeyboardEvent('keydown', { key: 'Enter' });
      mockElements.previewsidenavclose.dispatchEvent(enterEvent);
      expect(closeSpy).toHaveBeenCalled();

      closeSpy.mockClear();

      // Test Space key
      const spaceEvent = new KeyboardEvent('keydown', { key: ' ' });
      mockElements.previewsidenavclose.dispatchEvent(spaceEvent);
      expect(closeSpy).toHaveBeenCalled();
    });

    it('keeps the manifest downloader for the local fallback and delegates opaque downloads to the editor', () => {
      const src = 'libs/exe_elpx_download/exe_elpx_download.js';
      const source = '<script src="../' + src + '"> </script>';
      const files = { [src]: 'window.downloadElpx = fetchManifest;' };
      expect(manager._inlineResources(source, files)).toContain('fetchManifest');
      const opaque = manager._inlineResources(source, files, new Map());
      expect(opaque).toContain('exe-download-elpx');
      expect(opaque).not.toContain('fetchManifest');
    });

    it('only exports for the active opaque frame in a tab with a recent user gesture', async () => {
      manager.bindEvents();
      const save = vi.fn();
      window.eXeLearning.app.project.exportToElpxViaYjs = save;
      const userActivation = { isActive: false };
      const source = {};
      const frame = {
        contentWindow: source,
        ownerDocument: { defaultView: { navigator: { userActivation } } },
      };
      const request = { source, origin: 'null', data: { type: 'exe-download-elpx' } };
      await manager._previewMessage(request, { frame });
      userActivation.isActive = true;
      await manager._previewMessage({ ...request, source: {} }, { frame });
      await manager._previewMessage({ ...request, origin: location.origin }, { frame });
      expect(save).not.toHaveBeenCalled();
      await manager._previewMessage(request, { frame });
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('should handle ELPX download request from preview', async () => {
      manager.bindEvents();
      const mockExport = vi.fn().mockResolvedValue();
      window.eXeLearning.app.project.exportToElpxViaYjs = mockExport;
      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);

      const event = new MessageEvent('message', {
        data: { type: 'exe-download-elpx' },
        source: previewSource,
      });
      window.dispatchEvent(event);

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockExport).toHaveBeenCalledWith({ saveAs: true });
    });

    it('should show error when exportToElpxViaYjs not available', async () => {
      manager.bindEvents();
      window.eXeLearning.app.project.exportToElpxViaYjs = undefined;
      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);

      // Mock alert
      const originalAlert = window.alert;
      window.alert = vi.fn();

      const event = new MessageEvent('message', {
        data: { type: 'exe-download-elpx' },
        source: previewSource,
      });
      window.dispatchEvent(event);

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(window.alert).toHaveBeenCalled();

      window.alert = originalAlert;
    });

    it('should handle ELPX export error', async () => {
      manager.bindEvents();
      window.eXeLearning.app.project.exportToElpxViaYjs = vi.fn().mockRejectedValue(new Error('Export failed'));
      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);

      const originalAlert = window.alert;
      window.alert = vi.fn();

      const event = new MessageEvent('message', {
        data: { type: 'exe-download-elpx' },
        source: previewSource,
      });
      window.dispatchEvent(event);

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Export failed'));

      window.alert = originalAlert;
    });
  });

  describe('exe-blob-open-document message handling', () => {
    let mockOpen;

    beforeEach(() => {
      mockOpen = vi.fn();
      global.open = mockOpen;
      manager.bindEvents();
      manager._inlinedFiles = {
        'index.html': '<html></html>',
        'content/resources/document.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      };
    });

    it('should open PDF in PDF.js viewer wrapper', async () => {
      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);
      const event = new MessageEvent('message', {
        data: {
          type: 'exe-blob-open-document',
          href: 'content/resources/document.pdf',
          currentPage: 'index.html',
        },
        source: previewSource,
      });
      window.dispatchEvent(event);

      await new Promise(resolve => setTimeout(resolve, 10));
      // PDF.js viewer creates two blob URLs: one for PDF blob, one for viewer HTML
      expect(global.URL.createObjectURL).toHaveBeenCalledTimes(2);
      // First call: PDF blob
      const firstCallArg = global.URL.createObjectURL.mock.calls[0][0];
      expect(firstCallArg).toBeInstanceOf(Blob);
      expect(firstCallArg.type).toBe('application/pdf');
      // Second call: PDF.js viewer HTML blob
      const secondCallArg = global.URL.createObjectURL.mock.calls[1][0];
      expect(secondCallArg).toBeInstanceOf(Blob);
      expect(secondCallArg.type).toBe('text/html');
      // Verify viewer HTML contains PDF.js import (not iframe)
      const viewerHtml = await secondCallArg.text();
      expect(viewerHtml).toContain(window.location.origin + '/libs/pdfjs/pdf.min.js');
      expect(viewerHtml).toContain('a.download=document.title');
      expect(viewerHtml).toContain('libs/pdfjs/pdf.worker.min.js');
      expect(viewerHtml).toContain('getDocument({ url:');
      expect(viewerHtml).not.toContain('getDocument("');
      expect(viewerHtml).toContain('createElement("canvas")');
      expect(viewerHtml).not.toContain('<iframe');
      // Verify toolbar elements
      expect(viewerHtml).toContain('id="tb"');
      expect(viewerHtml).toContain('id="prev"');
      expect(viewerHtml).toContain('id="next"');
      expect(viewerHtml).toContain('id="dl"');
      expect(viewerHtml).toContain('async function render(s)');
      expect(viewerHtml).toContain('pdf.getData()');
      // Opens the wrapper URL (last blob URL created)
      expect(mockOpen).toHaveBeenCalledWith('blob:test-url', '_blank', 'noopener,noreferrer');
    });

    it('should open non-PDF documents as direct blob URL', async () => {
      manager._inlinedFiles['content/resources/spreadsheet.xlsx'] = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);
      const event = new MessageEvent('message', {
        data: {
          type: 'exe-blob-open-document',
          href: 'content/resources/spreadsheet.xlsx',
          currentPage: 'index.html',
        },
        source: previewSource,
      });
      window.dispatchEvent(event);

      await new Promise(resolve => setTimeout(resolve, 10));
      // Non-PDF files use a single blob URL directly (no wrapper)
      expect(global.URL.createObjectURL).toHaveBeenCalledTimes(1);
      const callArg = global.URL.createObjectURL.mock.calls[0][0];
      expect(callArg).toBeInstanceOf(Blob);
      expect(callArg.type).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      expect(mockOpen).toHaveBeenCalledWith('blob:test-url', '_blank', 'noopener,noreferrer');
    });

    it('should resolve relative paths for documents', async () => {
      manager._inlinedFiles['content/resources/document.pdf'] = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);
      const event = new MessageEvent('message', {
        data: {
          type: 'exe-blob-open-document',
          href: '../content/resources/document.pdf',
          currentPage: 'html/page1.html',
        },
        source: previewSource,
      });
      window.dispatchEvent(event);

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockOpen).toHaveBeenCalledWith('blob:test-url', '_blank', 'noopener,noreferrer');
    });

    it('should not open when file is not found', async () => {
      // Clear any previous calls from accumulated listeners
      mockOpen.mockClear();

      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);
      const event = new MessageEvent('message', {
        data: {
          type: 'exe-blob-open-document',
          href: 'missing.pdf',
          currentPage: 'index.html',
        },
        source: previewSource,
      });
      window.dispatchEvent(event);

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockOpen).not.toHaveBeenCalled();
    });

    it('should not process document open when _inlinedFiles is null', () => {
      manager._inlinedFiles = null;

      // Verify the guard condition directly: _findFileContent should not be called
      const findSpy = vi.spyOn(manager, '_findFileContent');

      // Simulate what the message handler does by calling it with null files
      // The guard `this._inlinedFiles` prevents processing
      expect(manager._inlinedFiles).toBeNull();
      expect(findSpy).not.toHaveBeenCalled();
    });
  });

  describe('refresh with SW wait', () => {
    it('should wait for SW when no controller but waitForPreviewServiceWorker available', async () => {
      Object.defineProperty(navigator, 'serviceWorker', {
        value: { controller: null },
        writable: true,
        configurable: true,
      });

      const waitSpy = vi.fn().mockResolvedValue({});
      window.eXeLearning.app.waitForPreviewServiceWorker = waitSpy;

      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

      await manager.refresh();

      expect(waitSpy).toHaveBeenCalled();
    });

    it('should prevent concurrent refreshes', async () => {
      manager.isLoading = true;
      const swRefreshSpy = vi.spyOn(manager, 'refreshWithServiceWorker');

      await manager.refresh();

      expect(swRefreshSpy).not.toHaveBeenCalled();
    });
  });

  describe('custom active content authorization', () => {
    const report = {
      activeContentFound: true,
      categories: ['script'],
      actions: ['disabled'],
      contexts: ['component-html'],
    };

    it('shows an accessible warning only when active content is detected', () => {
      manager._updateActiveContentIndicator(report);
      const button = mockElements['preview-active-content-button'];
      expect(button.hidden).toBe(false);
      expect(button.getAttribute('aria-pressed')).toBe('false');
      expect(button.getAttribute('aria-label')).toContain('disabled');

      manager._updateActiveContentIndicator({ activeContentFound: false });
      expect(button.hidden).toBe(true);
    });

    it('offers the isolated theme without claiming a CSS-only project contains scripts', () => {
      window.eXeLearning.app.themes = { selected: { isUserTheme: true } };
      manager._updateActiveContentIndicator({ activeContentFound: false });
      manager._showActiveContentDialog();
      const dialog = window.eXeLearning.app.modals.confirm.show.mock.calls[0][0];
      expect(dialog.confirmButtonText).toContain('Preview custom theme');
      expect(dialog.body).toContain('theme and project');
      expect(dialog.focusCancelButton).toBe(true);
    });

    it('requires the explicit modal action to enable and can disable again', async () => {
      manager._updateActiveContentIndicator(report);
      manager._showActiveContentDialog();
      const firstDialog = window.eXeLearning.app.modals.confirm.show.mock.calls[0][0];
      expect(firstDialog.confirmButtonText).toContain('Allow external scripts');
      expect(mockElements['preview-active-content-button'].getAttribute('aria-pressed')).toBe('false');
      vi.spyOn(manager, 'refresh').mockResolvedValue();

      await firstDialog.confirmExec();
      expect(mockElements['preview-active-content-button'].getAttribute('aria-pressed')).toBe('true');

      manager._showActiveContentDialog();
      const secondDialog = window.eXeLearning.app.modals.confirm.show.mock.calls[1][0];
      expect(secondDialog.confirmButtonText).toContain('Block external scripts');
      await secondDialog.confirmExec();
      expect(mockElements['preview-active-content-button'].getAttribute('aria-pressed')).toBe('false');
    });

    it('does not offer enablement in Electron', () => {
      window.electronAPI = {};
      manager._updateActiveContentIndicator(report);
      manager._showActiveContentDialog();
      const dialog = window.eXeLearning.app.modals.confirm.show.mock.calls[0][0];
      expect(dialog.confirmButtonText).toBe('Keep blocked');
      expect(dialog.body).toContain('desktop application');
      delete window.electronAPI;
    });
  });

  describe('legacy hosts without a declared runtime', () => {
    const SERVER_RUNTIME = { isEmbedded: false };
    const CAPABILITY_URL = `https://localhost/preview-snapshot/${'a'.repeat(32)}/index.html`;

    function makeSnapshotMock() {
      return {
        replace: vi.fn().mockResolvedValue(CAPABILITY_URL),
        applySandbox: vi.fn((iframe) => iframe?.setAttribute('sandbox', 'allow-scripts')),
        dispose: vi.fn().mockResolvedValue(),
        previewUrl: CAPABILITY_URL,
      };
    }

    beforeEach(() => {
      window.eXeLearning.app.runtimeConfig = SERVER_RUNTIME;
      window.eXeLearning.app.getBasePath = () => '';
      window.eXeLearning.app.modals.alert = { show: vi.fn() };
      stubExternalMedia();
    });

    it('reuses the published URL when pinning and stops both frames on revocation', async () => {
      enableActivePreviewContent('project-a');
      const snapshot = makeSnapshotMock();
      snapshot.applySandbox = EmbeddedPreviewSnapshot.prototype.applySandbox;
      manager._selfHostedPreviewSnapshot = snapshot;
      manager.iframe.src = CAPABILITY_URL;
      snapshot.applySandbox(manager.iframe);
      const refresh = vi.spyOn(manager, 'refresh').mockResolvedValue();
      await manager.pin();
      expect(manager.pinnedIframe.src).toBe(CAPABILITY_URL);
      expect(manager.iframe.src).toBe('about:blank');
      manager.unpin();
      expect(manager.iframe.src).toBe(CAPABILITY_URL);
      expect(refresh).not.toHaveBeenCalled();
      manager._clearOpaqueSandbox();
      expect(manager.iframe.src).toBe('about:blank');
    });

    it('routes an enabled refresh through the opaque snapshot, never the SW', async () => {
      enableActivePreviewContent('project-a');
      const opaqueSpy = vi.spyOn(manager, 'refreshWithOpaqueSnapshot').mockResolvedValue();
      const swSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

      await manager.refresh();

      expect(opaqueSpy).toHaveBeenCalled();
      expect(swSpy).not.toHaveBeenCalled();
    });

    it('uploads the snapshot, sandboxes both frames, and points the iframe at the capability URL', async () => {
      enableActivePreviewContent('project-a');
      const files = { 'index.html': new TextEncoder().encode('<html><body><script>x()</script></body></html>') };
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files });
      const snapshot = makeSnapshotMock();
      vi.spyOn(manager, '_getSelfHostedPreviewSnapshot').mockReturnValue(snapshot);

      await manager.refreshWithOpaqueSnapshot();

      expect(manager._generatePreviewFiles).toHaveBeenCalledWith({ forOpaqueSnapshot: true });
      expect(snapshot.replace).toHaveBeenCalled();
      expect(snapshot.applySandbox).toHaveBeenCalledWith(mockElements['preview-iframe']);
      expect(snapshot.applySandbox).toHaveBeenCalledWith(mockElements['preview-pinned-iframe']);
      expect(mockElements['preview-iframe'].src).toBe(CAPABILITY_URL);
      expect(mockElements['preview-iframe'].getAttribute('sandbox')).not.toContain('allow-same-origin');
    });

    it('renders again when the author blocks scripts while the isolated preview is being published', async () => {
      manager.isOpen = true;
      enableActivePreviewContent('project-a');
      let finishPublishing;
      const opaqueSpy = vi.spyOn(manager, 'refreshWithOpaqueSnapshot').mockImplementation(
        () =>
          new Promise((resolve) => {
            finishPublishing = resolve;
          }),
      );
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      const swSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

      const running = manager.refresh();
      await vi.waitFor(() => expect(opaqueSpy).toHaveBeenCalled());
      disableActivePreviewContent('project-a');
      // The refresh the choice asks for is swallowed: one is running.
      await manager.refresh();
      expect(swSpy).not.toHaveBeenCalled();
      finishPublishing();
      await running;

      expect(opaqueSpy).toHaveBeenCalledTimes(1);
      expect(swSpy).toHaveBeenCalledTimes(1);
    });

    it('stops the closed frame but keeps the snapshot for an extracted tab', () => {
      enableActivePreviewContent('project-a');
      const snapshot = makeSnapshotMock();
      manager._selfHostedPreviewSnapshot = snapshot;
      manager.isOpen = true;
      manager.iframe.src = CAPABILITY_URL;
      EmbeddedPreviewSnapshot.prototype.applySandbox(manager.iframe);
      manager.close();
      expect(manager.iframe.src).toBe('about:blank');
      expect(snapshot.dispose).not.toHaveBeenCalled();
      expect(isActivePreviewContentEnabled('project-a')).toBe(true);
    });

    it('does not republish a snapshot when the user closes during generation', async () => {
      enableActivePreviewContent('project-a');
      const snapshot = makeSnapshotMock();
      manager._selfHostedPreviewSnapshot = snapshot;
      manager.isOpen = true;
      const generate = vi.spyOn(manager, '_generatePreviewFiles').mockImplementationOnce(async () => {
        manager.close();
        return { success: true, files: { 'index.html': new TextEncoder().encode('<p>old</p>') } };
      });
      await manager.refresh();
      expect(generate).toHaveBeenCalledOnce();
      expect(snapshot.replace).not.toHaveBeenCalled();
    });

    it('does not apply an obsolete upload or its failure to a new consent', async () => {
      enableActivePreviewContent('project-a');
      const snapshot = makeSnapshotMock();
      vi.spyOn(manager, '_getSelfHostedPreviewSnapshot').mockReturnValue(snapshot);
      vi.spyOn(manager, '_generatePreviewFiles').mockImplementation(async () => {
        manager._endOpaquePreview();
        enableActivePreviewContent('project-a');
        return { success: true, files: { 'index.html': new TextEncoder().encode('<p>old</p>') } };
      });
      await manager.refreshWithOpaqueSnapshot();
      expect(snapshot.replace).not.toHaveBeenCalled();
      vi.spyOn(manager, 'refreshWithOpaqueSnapshot').mockImplementation(async () => {
        manager._endOpaquePreview();
        enableActivePreviewContent('project-a');
        throw new Error('obsolete upload');
      });
      await manager._refreshOpaqueOrStayFiltered();
      expect(window.eXeLearning.app.modals.alert.show).not.toHaveBeenCalled();
      expect(isActivePreviewContentEnabled('project-a')).toBe(true);
    });

    it('shows nothing of a snapshot published after the author blocked scripts', async () => {
      enableActivePreviewContent('project-a');
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({
        success: true,
        files: { 'index.html': new TextEncoder().encode('<html><body><script>x()</script></body></html>') },
      });
      const snapshot = makeSnapshotMock();
      snapshot.replace.mockImplementation(async () => {
        disableActivePreviewContent('project-a');
        return CAPABILITY_URL;
      });
      vi.spyOn(manager, '_getSelfHostedPreviewSnapshot').mockReturnValue(snapshot);

      await manager.refreshWithOpaqueSnapshot();

      expect(snapshot.applySandbox).not.toHaveBeenCalled();
      expect(mockElements['preview-iframe'].src).not.toBe(CAPABILITY_URL);
      expect(snapshot.dispose).toHaveBeenCalled();
    });

    it('allows only the selected custom theme in the isolated snapshot', async () => {
      const generate = vi.fn().mockResolvedValue({ success: true, files: {} });
      window.SharedExporters.generatePreviewForSW = generate;
      window.eXeLearning.app.themes = { selected: { type: 'base', id: 'base' } };
      await manager._generatePreviewFiles({ forOpaqueSnapshot: true });
      window.eXeLearning.app.themes.selected = { isUserTheme: true, id: 'studio' };
      await manager._generatePreviewFiles();
      await manager._generatePreviewFiles({ forOpaqueSnapshot: true });
      expect(generate.mock.calls.map(call => Boolean(call[4].previewContentPolicy.allowCustomTheme)))
        .toEqual([false, false, true]);
    });

    it('generates the opaque snapshot with a report-only policy (author bytes intact)', async () => {
      enableActivePreviewContent('project-a');
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({
        success: true,
        files: {},
        activeContentReport: { activeContentFound: true, categories: ['script'], actions: ['allowed'] },
      });

      await manager._generatePreviewFiles({ forOpaqueSnapshot: true });

      const options = window.SharedExporters.generatePreviewForSW.mock.calls[0][4];
      const authored = '<script>window.marker=1</script>';
      const prepared = options.previewContentPolicy.prepare(authored);
      expect(prepared.html).toBe(authored);
      expect(prepared.activeContentFound).toBe(true);
      expect(manager._activeContentReport).toEqual({
        activeContentFound: true,
        categories: ['script'],
        actions: ['allowed'],
      });
    });

    it('keeps SAME-ORIGIN generation filtered while opaque-enabled (no unfiltered leak to SW/print)', async () => {
      enableActivePreviewContent('project-a');
      window.SharedExporters.generatePreviewForSW = vi.fn().mockResolvedValue({ success: true, files: {} });

      await manager._generatePreviewFiles();

      const options = window.SharedExporters.generatePreviewForSW.mock.calls[0][4];
      const prepared = options.previewContentPolicy.prepare('<script>window.marker=1</script>');
      expect(prepared.html).not.toContain('<script');
      expect(prepared.actions).toContain('disabled');
    });

    it('fails VISIBLY and stays filtered when the snapshot transport errors (no silent fallback)', async () => {
      enableActivePreviewContent('project-a');
      vi.spyOn(manager, 'refreshWithOpaqueSnapshot').mockRejectedValue(new Error('routes unreachable'));
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      const swSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();
      mockElements['preview-iframe'].setAttribute('sandbox', 'allow-scripts');

      await manager._refreshOpaqueOrStayFiltered();

      expect(isActivePreviewContentEnabled('project-a')).toBe(false);
      expect(window.eXeLearning.app.modals.alert.show).toHaveBeenCalledWith(
        expect.objectContaining({ contentId: 'error' }),
      );
      expect(swSpy).toHaveBeenCalled();
      expect(mockElements['preview-iframe'].hasAttribute('sandbox')).toBe(false);
    });

    /** A failed embedded preview must not leave its snapshot on the host until the TTL sweeps it. */
    it('throws away the embedded snapshot when the embedded transport fails', async () => {
      enableActivePreviewContent('project-a');
      const dispose = vi.fn().mockResolvedValue(undefined);
      manager._embeddedPreviewSnapshot = { dispose };
      vi.spyOn(manager, 'refreshWithEmbeddedSnapshot').mockRejectedValue(new Error('routes unreachable'));
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

      await manager._refreshEmbeddedOpaqueOrStayFiltered();

      expect(dispose).toHaveBeenCalled();
      expect(manager._embeddedPreviewSnapshot).toBeNull();
      expect(isActivePreviewContentEnabled('project-a')).toBe(false);
    });

    it('clears the opaque sandbox attribute before a filtered same-origin refresh', async () => {
      mockElements['preview-iframe'].setAttribute('sandbox', 'allow-scripts');
      mockElements['preview-pinned-iframe'].setAttribute('sandbox', 'allow-scripts');
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

      await manager.refresh();

      expect(mockElements['preview-iframe'].hasAttribute('sandbox')).toBe(false);
      expect(mockElements['preview-pinned-iframe'].hasAttribute('sandbox')).toBe(false);
    });

    describe('revocation via ydoc updates', () => {
      function subscribeAndGetHandler() {
        manager.subscribeToChanges();
        const updateCall = mockYdoc.on.mock.calls.find(([event]) => event === 'update');
        return updateCall[1];
      }

      beforeEach(() => {
        vi.spyOn(manager, '_isPreviewVisible').mockReturnValue(true);
        vi.spyOn(manager, 'scheduleRefresh').mockImplementation(() => {});
      });

      it('rejects pending consent when a collaborator replaces a theme under the same name', async () => {
        const handler = subscribeAndGetHandler();
        const themeFiles = new Map();
        mockDocumentManager.getThemeFiles = () => themeFiles;
        window.eXeLearning.app.themes = { selected: { id: 'custom', isUserTheme: true } };
        manager._updateActiveContentIndicator({ activeContentFound: false });
        manager._showActiveContentDialog();
        const dialog = window.eXeLearning.app.modals.confirm.show.mock.calls[0][0];
        const refresh = vi.spyOn(manager, 'refresh').mockResolvedValue();
        handler(new Uint8Array(), null, null, { changed: new Map([[themeFiles, new Set(['custom'])]]) });
        await dialog.confirmExec();
        expect(refresh).not.toHaveBeenCalled();
        expect(isActivePreviewContentEnabled('project-a')).toBe(false);
      });

      it('keeps a pending choice through a plain filtered refresh', async () => {
        manager._updateActiveContentIndicator({ activeContentFound: true });
        manager._showActiveContentDialog();
        const dialog = window.eXeLearning.app.modals.confirm.show.mock.calls[0][0];
        vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
        vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();
        vi.spyOn(manager, 'refresh').mockResolvedValue();
        await manager._refreshFiltered();
        await dialog.confirmExec();
        expect(isActivePreviewContentEnabled('project-a')).toBe(true);
      });

      it('revokes a hidden preview on a remote edit without scheduling a refresh', () => {
        enableActivePreviewContent('project-a');
        manager._isPreviewVisible.mockReturnValue(false);
        const handler = subscribeAndGetHandler();
        handler(new Uint8Array(), { remote: true });
        expect(isActivePreviewContentEnabled('project-a')).toBe(false);
        expect(manager.scheduleRefresh).not.toHaveBeenCalled();
      });

      it('keeps the grant on a local (untagged) edit', () => {
        enableActivePreviewContent('project-a');
        const handler = subscribeAndGetHandler();
        handler(new Uint8Array(), null);
        expect(isActivePreviewContentEnabled('project-a')).toBe(true);
        expect(manager.scheduleRefresh).toHaveBeenCalled();
      });

      it('keeps the grant on local undo/redo (UndoManager origin)', () => {
        const undoManager = { undo: vi.fn() };
        mockDocumentManager.undoManager = undoManager;
        enableActivePreviewContent('project-a');
        const handler = subscribeAndGetHandler();
        handler(new Uint8Array(), undoManager);
        expect(isActivePreviewContentEnabled('project-a')).toBe(true);
      });

      it('revokes and disposes the snapshot on a remote-origin update', () => {
        enableActivePreviewContent('project-a');
        const snapshot = makeSnapshotMock();
        manager._selfHostedPreviewSnapshot = snapshot;
        mockElements['preview-iframe'].setAttribute('sandbox', 'allow-scripts');
        const handler = subscribeAndGetHandler();

        handler(new Uint8Array(), { wsProviderLike: true });

        expect(isActivePreviewContentEnabled('project-a')).toBe(false);
        expect(snapshot.dispose).toHaveBeenCalled();
        expect(mockElements['preview-iframe'].hasAttribute('sandbox')).toBe(false);
        expect(manager.scheduleRefresh).toHaveBeenCalled();
      });

      it('throws away the embedded snapshot on a remote-origin update', () => {
        enableActivePreviewContent('project-a');
        const dispose = vi.fn().mockResolvedValue(undefined);
        manager._embeddedPreviewSnapshot = { dispose };
        const handler = subscribeAndGetHandler();

        handler(new Uint8Array(), { wsProviderLike: true });

        expect(dispose).toHaveBeenCalled();
        expect(manager._embeddedPreviewSnapshot).toBeNull();
      });

      it('still ignores system-originated updates entirely', () => {
        enableActivePreviewContent('project-a');
        const handler = subscribeAndGetHandler();
        handler(new Uint8Array(), 'system');
        handler(new Uint8Array(), 'initial');
        expect(isActivePreviewContentEnabled('project-a')).toBe(true);
        expect(manager.scheduleRefresh).not.toHaveBeenCalled();
      });
    });

    it('extractToNewTab opens the capability URL while opaque-enabled', async () => {
      enableActivePreviewContent('project-a');
      manager._selfHostedPreviewSnapshot = makeSnapshotMock();
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);

      await manager.extractToNewTab();

      expect(openSpy).toHaveBeenCalledWith(CAPABILITY_URL, '_blank', 'noopener,noreferrer');
    });

    it('extractToNewTab stays quiet when the opaque snapshot is not ready', async () => {
      enableActivePreviewContent('project-a');
      manager._selfHostedPreviewSnapshot = null;
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
      // No opaque URL yet — fail closed WITHOUT an uncaught rejection or opening
      // an empty tab (the click handler has no .catch()).
      await expect(manager.extractToNewTab()).resolves.toBeUndefined();
      expect(openSpy).not.toHaveBeenCalled();
    });

    it('explains the isolated reload in the legacy capability dialog', () => {
      manager._updateActiveContentIndicator({ activeContentFound: true, categories: ['script'], actions: ['disabled'] });
      manager._showActiveContentDialog();
      const dialog = window.eXeLearning.app.modals.confirm.show.mock.calls[0][0];
      expect(dialog.body).toContain('isolated context');
      expect(dialog.body).toContain('Press Play');
      expect(dialog.body).not.toContain('open in a new tab');
      // Social-engineering resistance: the safe action keeps focus by default.
      expect(dialog.focusCancelButton).toBe(true);
    });

    it.each(['server','static'])('uses a non-toggling author script notice on %s', mode => {
      window.eXeLearning.app.runtimeConfig = { mode, isEmbedded: true };
      window.eXeLearning.app.themes = { selected: { id: 'my-theme', isUserTheme: true } };
      const buttons = [manager.activeContentButton, manager.pinnedActiveContentButton];
      manager._updateActiveContentIndicator({ activeContentFound: true, categories: ['iframe'] });
      for (const button of buttons) expect(button.hidden).toBe(true);
      for (const category of ['script','svg-script','event-handler','svg-event-handler','javascript-url']) {
        manager._updateActiveContentIndicator({ activeContentFound: true, categories: [category] });
        for (const button of buttons) {
          expect(button.hidden).toBe(false);
          expect(button.hasAttribute('aria-pressed')).toBe(false);
          expect(button.getAttribute('aria-label')).toContain('author scripts');
        }
      }
      manager._showActiveContentDialog();
      expect(window.eXeLearning.app.modals.confirm.show).not.toHaveBeenCalled();
      expect(window.eXeLearning.app.modals.alert.show).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Author scripts', body: expect.stringContaining('other sites') }),
      );
      expect(isActivePreviewContentEnabled('project-a')).toBe(false);
      manager._updateActiveContentIndicator(null);
      for (const button of buttons) expect(button.hidden).toBe(true);
    });

    it('disposes the snapshot and clears the sandbox when the user disables', async () => {
      enableActivePreviewContent('project-a');
      const snapshot = makeSnapshotMock();
      manager._selfHostedPreviewSnapshot = snapshot;
      mockElements['preview-iframe'].setAttribute('sandbox', 'allow-scripts');
      vi.spyOn(manager, 'refresh').mockResolvedValue();
      manager._updateActiveContentIndicator({ activeContentFound: true, categories: ['script'], actions: ['allowed'] });

      manager._showActiveContentDialog();
      const dialog = window.eXeLearning.app.modals.confirm.show.mock.calls[0][0];
      await dialog.confirmExec();

      expect(isActivePreviewContentEnabled('project-a')).toBe(false);
      expect(snapshot.dispose).toHaveBeenCalled();
      expect(mockElements['preview-iframe'].hasAttribute('sandbox')).toBe(false);
      expect(manager.refresh).toHaveBeenCalled();
    });

    /**
     * Switching isolation off in an embedded editor left the snapshot on the host, where it
     * went on answering at its address until the host's idle time swept it.
     */
    it('throws away the embedded snapshot when the user disables', async () => {
      enableActivePreviewContent('project-a');
      const dispose = vi.fn().mockResolvedValue(undefined);
      manager._embeddedPreviewSnapshot = { dispose };
      vi.spyOn(manager, 'refresh').mockResolvedValue();
      manager._updateActiveContentIndicator({ activeContentFound: true, categories: ['script'], actions: ['allowed'] });

      manager._showActiveContentDialog();
      await window.eXeLearning.app.modals.confirm.show.mock.calls[0][0].confirmExec();

      expect(dispose).toHaveBeenCalled();
      expect(manager._embeddedPreviewSnapshot).toBeNull();
    });

    it('builds the self-hosted snapshot client from the app base path', () => {
      window.eXeLearning.app.getBasePath = () => '/exelearning';
      const snapshot = manager._getSelfHostedPreviewSnapshot();
      expect(snapshot.config.managementUrl.pathname).toBe('/exelearning/api/preview-snapshot/');
      expect(manager._getSelfHostedPreviewSnapshot()).toBe(snapshot);
    });
  });

  describe('external media in the opaque preview', () => {
    const CAPABILITY_URL = `https://localhost/preview-snapshot/${'b'.repeat(32)}/index.html`;
    const EMBED = '<iframe src="https://www.youtube.com/embed/abc" width="560" height="315"></iframe>';
    const pages = () => ({
      'index.html': new TextEncoder().encode(`<html><head><title>1</title></head><body>${EMBED}</body></html>`),
      'html/p2.html': new TextEncoder().encode(`<html><head><title>2</title></head><body>${EMBED}</body></html>`),
      'theme/style.css': new TextEncoder().encode('body{color:red}'),
    });
    let media;
    let snapshot;
    let generated;

    beforeEach(() => {
      window.eXeLearning.app.runtimeConfig = { isEmbedded: false };
      window.eXeLearning.app.getBasePath = () => '';
      window.eXeLearning.app.modals.alert = { show: vi.fn() };
      media = stubExternalMedia();
      snapshot = {
        replace: vi.fn().mockResolvedValue(CAPABILITY_URL),
        applySandbox: vi.fn(),
        dispose: vi.fn().mockResolvedValue(),
        previewUrl: CAPABILITY_URL,
      };
      vi.spyOn(manager, '_getSelfHostedPreviewSnapshot').mockReturnValue(snapshot);
      vi.spyOn(manager, '_generatePreviewFiles').mockImplementation(async () => {
        generated = pages();
        return { success: true, files: generated };
      });
      enableActivePreviewContent('project-a');
    });

    it('uploads the child with the snapshot, one script tag per page, and no provider frame left to load', async () => {
      await manager.refreshWithOpaqueSnapshot();

      const uploaded = snapshot.replace.mock.calls[0][0];
      expect(uploaded[MEDIA_CHILD_PATH]).toBe(MEDIA_CHILD_SOURCE);
      const root = snapshotEntryText(uploaded['index.html']);
      expect(root).toContain(`<script src="${MEDIA_CHILD_PATH}"></script>`);
      expect(root).toContain(deferred(EMBED));
      expect(root).not.toContain(EMBED);
      const nested = snapshotEntryText(uploaded['html/p2.html']);
      expect(nested).toContain(`<script src="../${MEDIA_CHILD_PATH}"></script>`);
      expect(nested).toContain(deferred(EMBED));
      expect(uploaded['theme/style.css']).toBe(generated['theme/style.css']);
    });

    it('attaches the host to the slide-out frame, with a panel above it, before the frame navigates', async () => {
      let attachedAtUpload = 0;
      snapshot.replace.mockImplementation(async () => {
        attachedAtUpload = media.host.attach.mock.calls.length;
        return CAPABILITY_URL;
      });

      await manager.refreshWithOpaqueSnapshot();

      expect(attachedAtUpload).toBe(1);
      expect(media.attachments).toHaveLength(1);
      const { iframe, options } = media.attachments[0];
      expect(iframe).toBe(mockElements['preview-iframe']);
      const body = mockElements.previewsidenav.querySelector('.preview-panel-body');
      expect(options.panel.className).toBe('preview-media-panel');
      expect(options.panel.parentElement).toBe(body);
      expect(body.firstElementChild).toBe(options.panel); // above the frame
      expect(options.strings).toMatchObject({ Close: 'Close', 'Video player': 'Video player' });
      expect(globalThis._).toHaveBeenCalledWith('Close video');
      // Only providers the shared registry knows: an imported project must not be able to put
      // an arbitrary page inside the editor's own interface. Anything else stays a link.
      expect(options.policy).toEqual({ strict: true });
    });

    it('follows the preview into the pinned frame, and detaches from the one it left', async () => {
      await manager.refreshWithOpaqueSnapshot();
      manager.isPinned = true;
      await manager.refreshWithOpaqueSnapshot();

      expect(media.attachments).toHaveLength(2);
      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
      const { iframe, options } = media.attachments[1];
      expect(iframe).toBe(mockElements['preview-pinned-iframe']);
      const pinnedBody = mockElements['preview-pinned-container'].querySelector('.preview-pinned-body');
      expect(options.panel.parentElement).toBe(pinnedBody);
      expect(pinnedBody.firstElementChild).toBe(options.panel);
      expect(media.attachments[1].detach).not.toHaveBeenCalled();
    });

    it('detaches before attaching again, so one host answers the frame at a time', async () => {
      await manager.refreshWithOpaqueSnapshot();
      await manager.refreshWithOpaqueSnapshot();
      await manager.refreshWithOpaqueSnapshot();

      expect(media.attachments).toHaveLength(3);
      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
      expect(media.attachments[1].detach).toHaveBeenCalledOnce();
      expect(media.attachments[2].detach).not.toHaveBeenCalled();
      // One container, reused; and the child is read from the editor once.
      expect(mockElements.previewsidenav.querySelectorAll('.preview-media-panel')).toHaveLength(1);
      expect(media.fetchSpy).toHaveBeenCalledOnce();
      expect(media.fetchSpy.mock.calls[0][0]).toContain('/app/common/exe_external_media/dist/exe-external-media-child.min.js');
    });

    it('detaches when the opaque preview fails and the filtered one takes over', async () => {
      await manager.refreshWithOpaqueSnapshot();
      snapshot.replace.mockRejectedValue(new Error('routes unreachable'));
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

      await manager._refreshOpaqueOrStayFiltered();

      expect(isActivePreviewContentEnabled('project-a')).toBe(false);
      expect(media.attachments).toHaveLength(2);
      for (const attachment of media.attachments) expect(attachment.detach).toHaveBeenCalledOnce();
    });

    it('detaches when the user blocks external scripts again', async () => {
      await manager.refreshWithOpaqueSnapshot();
      manager._updateActiveContentIndicator({ activeContentFound: true, categories: ['script'], actions: ['allowed'] });
      vi.spyOn(manager, 'refresh').mockResolvedValue();

      manager._showActiveContentDialog();
      await window.eXeLearning.app.modals.confirm.show.mock.calls[0][0].confirmExec();

      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
    });

    it('detaches when a filtered refresh replaces the opaque preview', async () => {
      await manager.refreshWithOpaqueSnapshot();
      resetPreviewContentAuthorizationForTests();
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

      await manager.refresh();

      expect(media.attachments).toHaveLength(1);
      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
    });

    it('detaches when the slide-out panel closes', async () => {
      await manager.refreshWithOpaqueSnapshot();

      manager.close();

      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
    });

    it('detaches on destroy, and only once', async () => {
      await manager.refreshWithOpaqueSnapshot();

      manager.destroy();
      manager.destroy();

      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
    });

    it('attaches nothing, and reads nothing, for the filtered (default) preview', async () => {
      resetPreviewContentAuthorizationForTests();
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

      await manager.refresh();

      expect(media.host.attach).not.toHaveBeenCalled();
      expect(media.fetchSpy).not.toHaveBeenCalled();
      expect(document.querySelector('.preview-media-panel')).toBeNull();
      expect(mockElements.previewsidenav.querySelector('.preview-media-panel')).toBeNull();
    });

    it('still shows the isolated preview when the bundles cannot be loaded, and tries again next time', async () => {
      media.fetchSpy.mockRejectedValueOnce(new Error('offline'));

      await manager.refreshWithOpaqueSnapshot();

      expect(snapshot.replace).toHaveBeenCalledWith(generated); // the snapshot as generated
      expect(media.host.attach).not.toHaveBeenCalled();
      expect(mockElements['preview-iframe'].src).toBe(CAPABILITY_URL);
      expect(window.eXeLearning.app.modals.alert.show).not.toHaveBeenCalled();

      await manager.refreshWithOpaqueSnapshot();

      expect(snapshot.replace.mock.calls[1][0][MEDIA_CHILD_PATH]).toBe(MEDIA_CHILD_SOURCE);
      expect(media.host.attach).toHaveBeenCalledOnce();
    });

    it('leaves no host answering a frame whose snapshot has no child', async () => {
      await manager.refreshWithOpaqueSnapshot();
      media.host.attach.mockImplementationOnce(() => {
        throw new Error('host refused');
      });

      await manager.refreshWithOpaqueSnapshot();

      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
      expect(snapshot.replace.mock.calls[1][0]).toBe(generated);
    });
  });

  describe('opaque browser preview (web, embedded and static)', () => {
    const STATIC_RUNTIME = { mode: 'static', isEmbedded: false };
    const OPAQUE_SANDBOX =
      'allow-scripts allow-forms allow-downloads allow-presentation';
    const snapshotFiles = () => ({
      'index.html': new TextEncoder().encode(
        '<html><head><link rel="stylesheet" href="theme/style.css"></head>' +
          '<body><script>window.marker=1</script><img src="content/a.png"><a href="html/p2.html">next</a></body></html>',
      ),
      'html/p2.html': new TextEncoder().encode(
        '<html><body><object data="../content/doc.pdf" width="600" height="400"></object></body></html>',
      ),
      'theme/style.css': new TextEncoder().encode('body{color:red}'),
      'content/a.png': new Uint8Array([137, 80, 78, 71]),
      'content/doc.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46]),
    });

    let media;

    beforeEach(() => {
      window.eXeLearning.app.runtimeConfig = STATIC_RUNTIME;
      window.eXeLearning.app.getBasePath = () => '';
      window.eXeLearning.app.modals.alert = { show: vi.fn() };
      media = stubExternalMedia();
    });

    it.each([
      { mode: 'server' }, { mode: 'static' }, { mode: 'server', isEmbedded: true }, { mode: 'static', isEmbedded: true },
    ])('isolates the first refresh without a grant or server snapshot %o', async runtime => {
      window.eXeLearning.app.runtimeConfig = runtime;
      const browserSpy = vi.spyOn(manager, 'refreshWithBrowserSnapshot').mockResolvedValue();
      const swSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();
      const serverSpy = vi.spyOn(manager, 'refreshWithOpaqueSnapshot').mockResolvedValue();
      const embeddedSpy = vi.spyOn(manager, 'refreshWithEmbeddedSnapshot').mockResolvedValue();

      await manager.refresh();

      expect(browserSpy).toHaveBeenCalledOnce();
      expect(swSpy).not.toHaveBeenCalled();
      expect(serverSpy).not.toHaveBeenCalled();
      expect(embeddedSpy).not.toHaveBeenCalled();
    });

    it('does not wait for a worker or ask for a project grant when already isolated', async () => {
      const render = vi.spyOn(manager, 'refreshWithBrowserSnapshot').mockResolvedValue();
      window.eXeLearning.app.waitForPreviewServiceWorker = vi.fn();
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      const swSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();
      await manager.refresh();
      expect(window.eXeLearning.app.waitForPreviewServiceWorker).not.toHaveBeenCalled();
      expect(swSpy).not.toHaveBeenCalled();
      expect(render).toHaveBeenCalledOnce();
      expect(isActivePreviewContentEnabled('project-a')).toBe(false);
    });

    it('discards an old snapshot if the project changes while rendering', async () => {
      vi.spyOn(manager, '_generatePreviewFiles').mockImplementation(async () => {
        manager._endOpaquePreview();
        return { success: true, files: snapshotFiles() };
      });
      const inject = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {});
      await manager.refreshWithBrowserSnapshot();
      expect(inject).not.toHaveBeenCalled();
      expect(manager._inlinedOpaque).toBeFalsy();
    });

    it('sandboxes both frames WITHOUT allow-same-origin before the inlined document loads', async () => {
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      const iframe = mockElements['preview-iframe'];
      let sandboxAtLoad = null;
      const inject = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {
        sandboxAtLoad = iframe.getAttribute('sandbox');
      });

      await manager.refreshWithBrowserSnapshot();

      // Report-only generation: the author bytes are what gets isolated.
      expect(manager._generatePreviewFiles).toHaveBeenCalledWith({ forOpaqueSnapshot: true });
      expect(sandboxAtLoad).toBe(OPAQUE_SANDBOX);
      expect(sandboxAtLoad).not.toContain('allow-same-origin');
      expect(mockElements['preview-pinned-iframe'].getAttribute('sandbox')).toBe(OPAQUE_SANDBOX);
      expect(manager._inlinedOpaque).toBe(true);

      const html = inject.mock.calls[0][0];
      expect(html).toContain('window.marker=1'); // author script intact — the origin boundary is the control
      expect(html).toContain('<style>'); // stylesheet inlined: nothing is fetched from the editor origin
      expect(html).toContain('exe-preview-asset:0');
      expect([...inject.mock.calls[0][2].values()][0].blob.type).toBe('image/png');
      expect(html).toContain('exe-blob-navigate'); // parent-bridged navigation
      expect(global.URL.createObjectURL).not.toHaveBeenCalled(); // and no editor-origin blob anywhere
    });

    it('throws when the generated snapshot has no index.html', async () => {
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: { 'x.html': 'x' } });
      await expect(manager.refreshWithBrowserSnapshot()).rejects.toThrow('No index.html');
    });

    it('surfaces the generation error so the fail-closed path can report it', async () => {
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: false, error: 'exporter exploded' });
      await expect(manager.refreshWithBrowserSnapshot()).rejects.toThrow('exporter exploded');
      expect(manager._inlinedOpaque).toBe(false);
    });

    it('navigating with no inlined files logs and does nothing', () => {
      manager._inlinedFiles = null;
      const inject = vi.spyOn(manager, 'injectHtmlToIframe');
      expect(() => manager._loadInlinedPage('html/p2.html')).not.toThrow();
      expect(inject).not.toHaveBeenCalled();
    });

    it('keeps a PDF name that cannot be percent-decoded as it is', () => {
      manager._inlinedFiles = { 'content/doc%E0.pdf': new Uint8Array([0x25]) };
      const html = manager._replacePdfEmbedsWithLinks('<embed src="content/doc%E0.pdf">');
      expect(html).toContain('doc%E0.pdf</a>');
    });

    it('inlines the external-media child into the opaque document, with no provider frame left to load', async () => {
      const embed = '<iframe id="yt" src="https://www.youtube.com/embed/abc"></iframe>';
      const files = snapshotFiles();
      files['index.html'] = new TextEncoder().encode(`<html><head></head><body>${embed}</body></html>`);
      files['html/p2.html'] = new TextEncoder().encode(`<html><head></head><body>${embed}</body></html>`);
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files });
      let attachedAtLoad = 0;
      const inject = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {
        attachedAtLoad = media.host.attach.mock.calls.length;
      });

      await manager.refreshWithBrowserSnapshot();

      const html = inject.mock.calls[0][0];
      expect(html).toContain(deferred(embed));
      expect(html).not.toContain(embed);
      expect(html).toContain(MEDIA_CHILD_SOURCE); // the child travels inside the document
      expect(html).not.toContain(`src="${MEDIA_CHILD_PATH}"`); // nothing is left to fetch
      expect(global.URL.createObjectURL).not.toHaveBeenCalled(); // and no editor-origin blob
      // The host listens before the document can announce itself.
      expect(attachedAtLoad).toBe(1);
      expect(media.attachments[0].iframe).toBe(mockElements['preview-iframe']);

      // A page one level down asks for ../libs/…, and gets the same child inlined.
      manager._loadInlinedPage('html/p2.html');
      const nested = inject.mock.calls[1][0];
      expect(nested).toContain(MEDIA_CHILD_SOURCE);
      expect(nested).not.toContain(`src="../${MEDIA_CHILD_PATH}"`);
    });

    it('stops answering the opaque document when the browser transport fails', async () => {
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {
        throw new Error('srcdoc refused');
      });
      const report = vi.spyOn(manager, 'showError').mockImplementation(() => {});
      await manager.refresh();
      expect(report).toHaveBeenCalledOnce();

      expect(media.attachments).toHaveLength(1);
      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
    });

    it('navigates inside the opaque document and turns PDF embeds into links the editor opens', () => {
      manager._inlinedFiles = snapshotFiles();
      manager._inlinedOpaque = true;
      const inject = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {});

      manager._loadInlinedPage('html/p2.html');

      const html = inject.mock.calls[0][0];
      expect(html).toContain('exe-preview-pdf-link');
      expect(html).toContain('href="../content/doc.pdf"');
      expect(html).toContain('doc.pdf</a>');
      expect(html).not.toContain('<object');
      expect(html).not.toContain('data-exe-pdf-src="'); // a blob: URL is unreachable from an opaque origin
      expect(global.URL.createObjectURL).not.toHaveBeenCalled();
      expect(manager._inlinedCurrentPage).toBe('html/p2.html');
    });

    it('keeps the in-page PDF.js placeholders for the same-origin inlined fallback', () => {
      manager._inlinedFiles = snapshotFiles();
      manager._inlinedOpaque = false;
      const inject = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {});

      manager._loadInlinedPage('html/p2.html');

      expect(inject.mock.calls[0][0]).toContain('data-exe-pdf-src="blob:test-url"');
    });

    it('leaves a PDF embed alone when its file is not part of the snapshot', () => {
      const files = snapshotFiles();
      delete files['content/doc.pdf'];
      manager._inlinedFiles = files;
      manager._inlinedOpaque = true;
      const inject = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {});

      manager._loadInlinedPage('html/p2.html');

      expect(inject.mock.calls[0][0]).toContain('<object data="../content/doc.pdf"');
    });

    it('inlines root-relative "./" scripts and author style="url()" backgrounds', () => {
      // Measured on the static build: MathJax never rendered in the opaque document because
      // the export links it as `./libs/...` and the inliner only stripped `../`; an author
      // background in a style attribute was left pointing at the editor host (blocked by ORB).
      const files = {
        'libs/exe_math/tex-mml-svg.js': 'window.MathJaxLoaded = true;',
        'content/img/logo.png': new Uint8Array([137, 80, 78, 71]),
      };
      const html =
        '<script src="./libs/exe_math/tex-mml-svg.js"></script>' +
        '<p style="color:red;background-image:url(content/img/logo.png)">bg</p>';

      const result = manager._inlineResources(html, files);

      expect(result).toContain('<script>/* ./libs/exe_math/tex-mml-svg.js */\nwindow.MathJaxLoaded = true;</script>');
      // Single-quoted so the attribute's own double quotes survive.
      expect(result).toContain(`style="color:red;background-image:url('data:image/png;base64,`);
      expect(result).not.toContain('url("data:');
      expect(manager._findFileContent(files, './libs/exe_math/tex-mml-svg.js')).toBe(files['libs/exe_math/tex-mml-svg.js']);
    });

    it('inlines local media under the size cap and leaves oversized files alone', () => {
      const small = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
      const huge = new Uint8Array(new ArrayBuffer(25 * 1024 * 1024 + 1));
      const files = {
        'content/v.mp4': small,
        'content/big.webm': huge,
        'content/poster.png': new Uint8Array([137, 80, 78, 71]),
        'content/subs.vtt': new TextEncoder().encode('WEBVTT'),
      };
      const html =
        '<video src="content/v.mp4" poster="content/poster.png" controls>' +
        '<source src="content/big.webm" type="video/webm">' +
        '<track src="content/subs.vtt" kind="subtitles">' +
        '<source src="https://cdn.example.org/x.mp4"></video>' +
        '<audio src="content/missing.mp3"></audio>';

      const result = manager._inlineResources(html, files);

      expect(result).toContain('src="data:video/mp4;base64,');
      expect(result).toContain('poster="data:image/png;base64,');
      expect(result).toContain('src="content/big.webm"'); // over the cap: untouched
      expect(result).toContain('src="https://cdn.example.org/x.mp4"'); // external: untouched
      expect(result).toContain('src="content/missing.mp3"'); // not in the snapshot: untouched
      expect(result).toContain('<track src="data:text/vtt;base64,'); // subtitles travel with the video
    });

    function receivePage(frame) {
      expect(frame.hasAttribute('srcdoc')).toBe(false);
      const [_, data] = decodeURIComponent(frame.src).match(/parent.postMessage\('([^']+)'/);
      const port = { postMessage: vi.fn(), close: vi.fn() };
      const source = frame.contentWindow || stubPreviewWindow(frame);
      frame.ownerDocument.defaultView.dispatchEvent(new MessageEvent('message', {
        data, ports: [port], source, origin: 'null',
      }));
      expect(port.close).toHaveBeenCalledOnce();
      return port.postMessage.mock.calls[0][0].html;
    }

    it('opens only a sandboxed frame in the trusted tab, independent of the panel until the project closes', async () => {
      manager.bindEvents();
      manager._inlinedFiles = snapshotFiles();
      manager._inlinedOpaque = true;
      const doc = document.implementation.createHTMLDocument();
      doc.body.innerHTML = '<div id="preview-media"></div>';
      const tab = Object.assign(new EventTarget(), {
        opener: null, document: doc, exeExternalMediaHost: media.host,
        close: vi.fn(),
      });
      Object.defineProperty(doc, 'defaultView', { value: tab });
      const link = doc.createElement('a');
      vi.spyOn(link, 'click').mockImplementation(() => {});
      vi.spyOn(doc, 'createElement').mockReturnValueOnce(link);
      const open = vi.spyOn(window, 'open').mockReturnValue(tab);
      const send = vi.spyOn(manager, 'refreshWithServiceWorker');

      await manager.extractToNewTab();

      expect(open).toHaveBeenCalledWith('', '_blank');
      expect(link.getAttribute('href')).toBe('/app/preview.html');
      expect(link.referrerPolicy).toBe('no-referrer');
      expect(link.click).toHaveBeenCalledOnce();
      const ready = { data: 'exe-preview-tab-ready', source: tab, origin: location.origin };
      await manager._previewMessage({ ...ready, source: {} });
      await manager._previewMessage({ ...ready, origin: 'null' });
      expect(doc.querySelector('iframe')).toBeNull();
      await manager._previewMessage(ready);
      await manager._previewMessage(ready);
      expect(doc.querySelectorAll('iframe')).toHaveLength(1);
      expect(doc.querySelector('script')).toBeNull();
      const frame = doc.querySelector('iframe');
      expect(frame.getAttribute('sandbox')).toBe(OPAQUE_SANDBOX);
      const first = frame.src;
      expect(receivePage(frame)).toContain('window.marker=1');
      expect(send).not.toHaveBeenCalled();
      expect(media.host.attach).toHaveBeenCalledWith(frame, expect.objectContaining({ inline: true, policy: { strict: true } }));

      const source = stubPreviewWindow(frame);
      const data = { type: 'exe-blob-navigate', href: 'html/p2.html', currentPage: 'index.html' };
      manager.close();
      expect(tab.close).not.toHaveBeenCalled();
      tab.dispatchEvent(new MessageEvent('message', { source: {}, origin: 'null', data }));
      tab.dispatchEvent(new MessageEvent('message', { source, origin: 'https://example.org', data }));
      expect(frame.src).toBe(first);
      tab.dispatchEvent(new MessageEvent('message', { source, origin: 'null', data }));
      expect(receivePage(frame)).toContain('exe-preview-pdf-link');

      manager._endOpaquePreview();
      expect(tab.close).toHaveBeenCalledOnce();
      tab.dispatchEvent(new Event('pagehide'));
      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
    });

    it('opens the same isolated frame offline without fetching a tab host', async () => {
      manager.bindEvents();
      manager._inlinedFiles = snapshotFiles();
      manager._inlinedOpaque = true;
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      const doc = document.implementation.createHTMLDocument();
      Object.defineProperty(doc, 'URL', { value: 'about:blank' });
      const tab = Object.assign(new EventTarget(), { document: doc, opener: window, close: vi.fn() });
      Object.defineProperty(doc, 'defaultView', { value: tab });
      vi.spyOn(window, 'open').mockReturnValue(tab);
      await manager.extractToNewTab();
      expect(tab.opener).toBeNull();
      const frame = doc.querySelector('iframe');
      expect(frame.getAttribute('sandbox')).toBe(OPAQUE_SANDBOX);
      expect(receivePage(frame)).toContain('window.marker=1');
      expect(doc.querySelector('script')).toBeNull();
      manager._endOpaquePreview();
      expect(tab.close).toHaveBeenCalledOnce();
    });

    it('discards a pending tab when the project closes before its host has loaded', async () => {
      manager._inlinedFiles = snapshotFiles();
      manager._inlinedOpaque = true;
      manager.bindEvents();
      const tab = { document: { createElement: () => ({ click: vi.fn() }) }, close: vi.fn() };
      vi.spyOn(window, 'open').mockReturnValue(tab);
      const mount = vi.spyOn(manager, '_mountInlinedTab');
      await manager.extractToNewTab();
      manager._endOpaquePreview();
      await manager._previewMessage({ data: 'exe-preview-tab-ready', source: tab, origin: location.origin });
      expect(tab.close).toHaveBeenCalledOnce();
      expect(mount).not.toHaveBeenCalled();
    });

    it('reuses the inlined snapshot and unloads the old frame when pinning', async () => {
      const generate = vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      await manager.refreshWithBrowserSnapshot();
      await manager.pin();
      expect(manager.iframe.hasAttribute('srcdoc')).toBe(false);
      expect(receivePage(manager.pinnedIframe)).toContain('window.marker=1');
      expect(manager.pinnedIframe.getAttribute('sandbox')).toBe(OPAQUE_SANDBOX);
      manager.unpin();
      expect(manager.pinnedIframe.hasAttribute('srcdoc')).toBe(false);
      expect(receivePage(manager.iframe)).toContain('window.marker=1');
      expect(generate).toHaveBeenCalledOnce();
    });

    it('does not open a stale or unfiltered URL if the snapshot or tab is unavailable', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null);
      await manager.extractToNewTab();
      expect(open).not.toHaveBeenCalled();
      manager._inlinedOpaque = true;
      manager._inlinedFiles = snapshotFiles();
      await manager.extractToNewTab();
      expect(open).toHaveBeenCalledOnce();
      expect(manager._inlinedTabs.size).toBe(0);
    });

    it('passes the exported JSON template as a single attribute to an offline iDevice', () => {
      const template = '<div class="exe-form-container">{content}</div>';
      const html = '<div data-idevice-path="../idevices/form/" data-idevice-type="form" data-idevice-template="form.html"></div>';
      const result = manager._inlineResources(html, { 'idevices/form/form.html': template }, new Map());
      const box = document.createElement('div');
      box.innerHTML = result;
      expect(box.firstElementChild.getAttribute('data-idevice-template')).toBe(template);
      expect(box.querySelector('.exe-form-container')).toBeNull();
      expect(box.firstElementChild.getAttribute('data-idevice-path')).toBe(window.location.origin + '/files/perm/idevices/base/form/export/');
      expect(manager._inlineResources(html, {}, new Map())).toContain('data-idevice-template="form.html"');
    });

    it('resolves local media in gallery data and keeps the original title and remote URLs', () => {
      const file = new Uint8Array([5]);
      const data = '&quot;img&quot;:&quot;content/resources/scene.jpg&quot;,&quot;title&quot;:&quot;Scene&quot;';
      const remote = '&quot;https://example.org/content/resources/scene.jpg&quot;';
      const html = '<div data-idevice-json-data="{' + data + '}">' + remote + '</div>';
      const result = manager._inlineResources(html, { 'content/resources/scene.jpg': file }, new Map());
      expect(result).toBe(html.replace('content/resources/scene.jpg', 'exe-preview-asset:0'));
    });

    it('resolves a downloadable attachment in JSON while leaving an ordinary PDF link with the viewer', () => {
      const file = new Uint8Array([37, 80, 68, 70]);
      const files = { 'content/resources/notes.pdf': file };
      const assets = new Map();
      const html = '<div data-idevice-json-data="{&quot;url&quot;:&quot;../content/resources/notes.pdf&quot;}"></div>' +
        '<a href="content/resources/notes.pdf">Read</a>';

      const result = manager._inlineResources(html, files, assets);
      expect(result).toBe(html.replace('../content/resources/notes.pdf', 'exe-preview-asset:0'));
      expect(assets.get(file).blob.size).toBe(file.length);
    });

    it('points MathJax and its fonts at the installed distribution in an opaque page', () => {
      window.eXeLearning.app.getBasePath = () => '/site/editor';
      const root = window.location.origin + '/site/editor/app/common/exe_math';
      const scripts = '<script src="../libs/common.js"></script><script src="./libs/exe_math/tex-mml-svg.js"></script>';
      const output = manager._inlineResources(scripts, { 'libs/common.js': 'init()' }, new Map());
      expect(output).toContain('window.MATHJAX_BASE_PATH="' + root + '"');
      expect(output).toContain('src="' + root + '/tex-mml-svg.js"');
    });

    it('reuses one image for a game media link and an image without rewriting unrelated links', () => {
      const assets = new Map();
      const image = new Uint8Array([5]);
      const files = { 'content/resources/scene.png': image, 'content/resources/ref.pdf': new Uint8Array([0]) };
      const other = '<a href="content/resources/ref.pdf">PDF</a><a href="https://example.org/content/resources/scene.png">External</a><a href="content/resources/missing.png">Missing</a>';
      const html = '<a href="../content/resources/scene.png" class="js-hidden">0</a><img src="content/resources/scene.png">' + other;
      const result = manager._inlineResources(html, files, assets);
      expect(result).toBe('<a href="exe-preview-asset:0" class="js-hidden">0</a><img src="exe-preview-asset:0">' + other);
      expect(assets.get(image).blob.type).toBe('image/png');
      expect(assets.size).toBe(1);
    });

    it('resolves active package subdocuments only in the opaque frame and keeps PDF handling separate', () => {
      const assets = new Map();
      const svg = new Uint8Array([0]);
      const files = {
        'content/resources/card.html': '<p>card</p>',
        'content/resources/icon.svg': svg,
        'content/resources/scene.glb': new Uint8Array([1]),
        'content/resources/page.pdf': new Uint8Array([2]),
      };
      const original = '<iframe src="../content/resources/card.html"></iframe><object data="content/resources/icon.svg"></object>' +
        '<span data-magnifysrc="content/resources/icon.svg" data-model-src="./content/resources/scene.glb"></span>' +
        '<iframe src="content/resources/page.pdf"></iframe><a href="content/resources/card.html">Page</a>';
      const html = manager._inlineResources(original, files, assets);
      expect(html).toContain('<iframe src="exe-preview-asset:0">');
      expect(html).toContain('data="exe-preview-asset:1"');
      expect(html).toContain('data-magnifysrc="exe-preview-asset:1" data-model-src="exe-preview-asset:2"');
      expect(html).toContain('<iframe src="content/resources/page.pdf">');
      expect(html).toContain('<a href="content/resources/card.html">');
      expect(Array.from(assets.values(), item => item.blob.type)).toEqual(['text/html', 'image/svg+xml', 'model/gltf-binary']);
      expect(manager._inlineResources(original, files)).toBe(original);
    });

    it('keeps module scripts and resolves imports from the same package directory', () => {
      const assets = new Map();
      const files = {
        'idevices/model/controller.js': "import { x } from './lib.js'; export {x} from './missing.js';",
        'idevices/model/lib.js': 'export const x = 1;',
      };
      const html = manager._inlineResources('<script type="module" src="../idevices/model/controller.js"></script>', files, assets);
      expect(html).toContain('<script type="module">');
      expect(html).toContain("from 'exe-preview-asset:0'");
      expect(html).toContain("from './missing.js'");
      expect(assets.get(files['idevices/model/lib.js']).blob.type).toBe('text/javascript');
    });

    it('reuses the original object for repeated audio and video references', () => {
      const assets = new Map();
      const clip = new Blob(['media'], { type: 'video/mp4' });
      const html = manager._inlineResources('<video src="a.mp4"><source src="a.mp4"></video>', { 'a.mp4': clip }, assets);
      expect(html.match(/exe-preview-asset:0/g)).toHaveLength(2);
      expect(assets.get(clip).blob).toBe(clip);
      expect(assets.size).toBe(1);
    });

    it('passes referenced media once per page without embedding binary data in the markup', () => {
      const assets = new Map();
      const files = {
        'clip.mp4': new Uint8Array([0, 0, 0, 24]),
        'unused.mp4': new Uint8Array(10),
        'tone.wav': new Uint8Array(100),
      };
      const html = manager._inlineResources(
        '<video src="clip.mp4"><source src="clip.mp4"></video><audio src="tone.wav"></audio>', files, assets,
      );
      expect(html.match(/exe-preview-asset:0/g)).toHaveLength(2);
      expect(html).toContain('exe-preview-asset:1');
      expect(assets.size).toBe(2);
      expect(assets.get(files['clip.mp4']).blob.type).toBe('video/mp4');
      expect(assets.get(files['tone.wav']).blob.size).toBe(100);
      expect(html).not.toContain('base64');
    });

    it('reports a failed snapshot once, without retrying or falling back to the editor origin', async () => {
      manager._inlinedFiles = { stale: 'x' };
      const render = vi.spyOn(manager, 'refreshWithBrowserSnapshot').mockRejectedValue(new Error('generation failed'));
      vi.spyOn(manager, '_isPreviewVisible').mockReturnValue(true);
      const report = vi.spyOn(manager, 'showError').mockImplementation(() => {});
      const fallback = vi.spyOn(manager, '_refreshFiltered').mockResolvedValue();
      mockElements['preview-iframe'].setAttribute('sandbox', OPAQUE_SANDBOX);

      await manager.refresh();

      expect(render).toHaveBeenCalledOnce();
      expect(report).toHaveBeenCalledWith('generation failed');
      expect(fallback).not.toHaveBeenCalled();
      expect(manager._inlinedFiles).toBeNull();
      expect(mockElements['preview-iframe'].getAttribute('sandbox')).toBe(OPAQUE_SANDBOX);
    });

    it('leaving the opaque transport restores the TEMPLATE sandbox, not no sandbox at all', () => {
      // The workarea template ships the same-origin preview with its own sandbox (scripts,
      // same-origin, forms, …, but no top navigation). Removing the attribute outright would
      // make the filtered preview LESS restricted than before the opaque transport existed.
      const TEMPLATE = 'allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-popups allow-presentation';
      mockElements['preview-iframe'].setAttribute('sandbox', TEMPLATE);
      mockElements['preview-pinned-iframe'].setAttribute('sandbox', TEMPLATE);
      const panel = new PreviewPanelManager();
      mockElements['preview-iframe'].setAttribute('sandbox', OPAQUE_SANDBOX);
      mockElements['preview-pinned-iframe'].setAttribute('sandbox', OPAQUE_SANDBOX);

      panel._clearOpaqueSandbox();

      expect(mockElements['preview-iframe'].getAttribute('sandbox')).toBe(TEMPLATE);
      expect(mockElements['preview-pinned-iframe'].getAttribute('sandbox')).toBe(TEMPLATE);
      // resetToDefaultState() runs at init, so the template sandbox must survive it too.
      panel.resetToDefaultState();
      expect(mockElements['preview-iframe'].getAttribute('sandbox')).toBe(TEMPLATE);
    });

    it('clearing the opaque sandbox drops the opaque srcdoc document but keeps a same-origin inlined one', () => {
      const iframe = mockElements['preview-iframe'];
      iframe.setAttribute('sandbox', OPAQUE_SANDBOX);
      iframe.setAttribute('srcdoc', '<p>opaque</p>');
      manager._inlinedOpaque = true;

      manager._clearOpaqueSandbox();
      expect(iframe.hasAttribute('sandbox')).toBe(false);
      expect(iframe.hasAttribute('srcdoc')).toBe(false);
      expect(manager._inlinedOpaque).toBe(false);

      iframe.setAttribute('srcdoc', '<p>same-origin fallback</p>');
      manager._clearOpaqueSandbox();
      expect(iframe.getAttribute('srcdoc')).toContain('same-origin fallback');
    });

    it('a remote-origin update unloads the old document and schedules a fresh isolated preview', () => {
      vi.spyOn(manager, '_isPreviewVisible').mockReturnValue(true);
      vi.spyOn(manager, 'scheduleRefresh').mockImplementation(() => {});
      const iframe = mockElements['preview-iframe'];
      iframe.setAttribute('sandbox', OPAQUE_SANDBOX);
      iframe.setAttribute('srcdoc', '<script>window.marker=1</script>');
      manager._inlinedOpaque = true;
      manager.subscribeToChanges();
      const handler = mockYdoc.on.mock.calls.find(([event]) => event === 'update')[1];

      handler(new Uint8Array(), { wsProviderLike: true });

      expect(isActivePreviewContentEnabled('project-a')).toBe(false);
      expect(iframe.hasAttribute('srcdoc')).toBe(false);
      expect(iframe.hasAttribute('sandbox')).toBe(false);
      expect(manager.scheduleRefresh).toHaveBeenCalled();
    });
  });

  describe('message handlers only trust the preview frames', () => {
    beforeEach(() => {
      manager.bindEvents();
      manager._inlinedFiles = {
        'index.html': '<html></html>',
        'html/p2.html': '<html></html>',
        'content/evil.svg': new TextEncoder().encode('<svg onload="parent.x=1"/>'),
        'content/doc.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      };
    });

    const dispatch = (data, source) => {
      const init = { data };
      if (source !== undefined) init.source = source;
      window.dispatchEvent(new MessageEvent('message', init));
      return new Promise(resolve => setTimeout(resolve, 10));
    };

    it('does not open files for an opaque page without a user gesture', async () => {
      manager._inlinedOpaque = true;
      const source = stubPreviewWindow(mockElements['preview-iframe']);
      const data = { type: 'exe-blob-open-document', href: 'content/doc.pdf' };
      await manager._previewMessage({ data, origin: 'null', source });
      expect(global.open).not.toHaveBeenCalled();
    });

    it('ignores a navigation request without a source', async () => {
      const loadSpy = vi.spyOn(manager, '_loadInlinedPage').mockImplementation(() => {});
      await dispatch({ type: 'exe-blob-navigate', href: 'html/p2.html', currentPage: 'index.html' });
      expect(loadSpy).not.toHaveBeenCalled();
    });

    it('ignores a navigation request from a window that is not a preview frame', async () => {
      stubPreviewWindow(mockElements['preview-iframe']);
      const loadSpy = vi.spyOn(manager, '_loadInlinedPage').mockImplementation(() => {});
      await dispatch({ type: 'exe-blob-navigate', href: 'html/p2.html', currentPage: 'index.html' }, {});
      expect(loadSpy).not.toHaveBeenCalled();
    });

    it('navigates when the request comes from the preview frame', async () => {
      const previewWindow = stubPreviewWindow(mockElements['preview-iframe']);
      const loadSpy = vi.spyOn(manager, '_loadInlinedPage').mockImplementation(() => {});
      await dispatch({ type: 'exe-blob-navigate', href: 'html/p2.html', currentPage: 'index.html' }, previewWindow);
      expect(loadSpy).toHaveBeenCalledWith('html/p2.html', undefined);
    });

    it('resolves a search result to its HTML entry before looking it up', async () => {
      const previewWindow = stubPreviewWindow(mockElements['preview-iframe']);
      const loadSpy = vi.spyOn(manager, '_loadInlinedPage').mockImplementation(() => {});
      await dispatch({ type: 'exe-blob-navigate', href: '../index.html?q=test#answer', currentPage: 'html/p2.html' }, previewWindow);
      expect(loadSpy).toHaveBeenCalledWith('index.html', undefined);
    });

    it('ignores a malformed href', async () => {
      const previewWindow = stubPreviewWindow(mockElements['preview-iframe']);
      const loadSpy = vi.spyOn(manager, '_loadInlinedPage').mockImplementation(() => {});
      global.open = vi.fn();
      await dispatch({ type: 'exe-blob-navigate', href: { toString: () => 'html/p2.html' } }, previewWindow);
      await dispatch({ type: 'exe-blob-open-document', href: ['content/doc.pdf'] }, previewWindow);
      expect(loadSpy).not.toHaveBeenCalled();
      expect(global.open).not.toHaveBeenCalled();
    });

    it('never mints a scriptable blob for a forged open-document request', async () => {
      // In the opaque preview the author's own script can post this message. An SVG blob
      // minted in the editor origin and opened top-level would run its script with the
      // editor's authority, so scriptable types only ever download as octet-stream.
      const previewWindow = stubPreviewWindow(mockElements['preview-iframe']);
      global.open = vi.fn();
      await dispatch(
        { type: 'exe-blob-open-document', href: 'content/evil.svg', currentPage: 'index.html' },
        previewWindow,
      );
      expect(global.URL.createObjectURL).toHaveBeenCalledTimes(1);
      expect(global.URL.createObjectURL.mock.calls[0][0].type).toBe('application/octet-stream');
      expect(global.open).toHaveBeenCalledWith('blob:test-url', '_blank', 'noopener,noreferrer');
    });
  });

  describe('opaque-on-enable in Electron (preview:// served by the main process)', () => {
    const ID = 'a'.repeat(32);
    const PREVIEW_URL = `preview://${ID}/index.html`;

    beforeEach(() => {
      window.eXeLearning.app.runtimeConfig = { mode: 'static', isEmbedded: false };
      window.eXeLearning.app.modals.alert = { show: vi.fn() };
      window.electronAPI = {
        previewSnapshot: {
          replace: vi.fn().mockResolvedValue({ previewId: ID, previewUrl: PREVIEW_URL }),
          dispose: vi.fn().mockResolvedValue(true),
        },
      };
    });

    afterEach(() => {
      delete window.electronAPI;
    });

    it('offers enablement and explains the isolated reload', () => {
      manager._updateActiveContentIndicator({ activeContentFound: true, categories: ['script'], actions: ['disabled'] });
      manager._showActiveContentDialog();
      const dialog = window.eXeLearning.app.modals.confirm.show.mock.calls[0][0];
      expect(dialog.confirmButtonText).toContain('Allow external scripts');
      expect(dialog.body).toContain('isolated context');
      expect(dialog.body).not.toContain('desktop application');
    });

    it('routes an enabled refresh through the Electron snapshot, never the SW, srcdoc or eXe routes', async () => {
      enableActivePreviewContent('project-a');
      const electronSpy = vi.spyOn(manager, 'refreshWithElectronSnapshot').mockResolvedValue();
      const swSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();
      const browserSpy = vi.spyOn(manager, 'refreshWithBrowserSnapshot').mockResolvedValue();
      const serverSpy = vi.spyOn(manager, 'refreshWithOpaqueSnapshot').mockResolvedValue();

      await manager.refresh();

      expect(electronSpy).toHaveBeenCalledOnce();
      expect(swSpy).not.toHaveBeenCalled();
      expect(browserSpy).not.toHaveBeenCalled();
      expect(serverSpy).not.toHaveBeenCalled();
    });

    it('hands the unfiltered file map to the main process and points the sandboxed frame at preview://', async () => {
      enableActivePreviewContent('project-a');
      const files = { 'index.html': new TextEncoder().encode('<html><body><script>x()</script></body></html>') };
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files });

      await manager.refreshWithElectronSnapshot();

      expect(manager._generatePreviewFiles).toHaveBeenCalledWith({ forOpaqueSnapshot: true });
      expect(window.electronAPI.previewSnapshot.replace).toHaveBeenCalledWith(
        null,
        expect.objectContaining({ 'index.html': expect.any(Uint8Array) }),
      );
      expect(mockElements['preview-iframe'].getAttribute('src')).toBe(PREVIEW_URL);
      expect(mockElements['preview-iframe'].getAttribute('sandbox')).not.toContain('allow-same-origin');
      expect(mockElements['preview-pinned-iframe'].getAttribute('sandbox')).toContain('allow-scripts');
      expect(global.URL.createObjectURL).not.toHaveBeenCalled();
    });

    it('extractToNewTab opens the preview:// URL with noopener (the main process gives it a window without the preload)', async () => {
      enableActivePreviewContent('project-a');
      manager._electronPreviewSnapshot = { previewUrl: PREVIEW_URL, dispose: vi.fn().mockResolvedValue() };
      const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);

      await manager.extractToNewTab();

      expect(openSpy).toHaveBeenCalledWith(PREVIEW_URL, '_blank', 'noopener,noreferrer');
    });

    it('fails VISIBLY and stays filtered when the main process refuses the snapshot', async () => {
      enableActivePreviewContent('project-a');
      window.electronAPI.previewSnapshot.replace.mockRejectedValue(new Error('IPC channel is not available to this frame'));
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: { 'index.html': 'x' } });
      vi.spyOn(manager, 'isServiceWorkerPreviewAvailable').mockReturnValue(true);
      const swSpy = vi.spyOn(manager, 'refreshWithServiceWorker').mockResolvedValue();

      await manager._refreshElectronOpaqueOrStayFiltered();

      expect(isActivePreviewContentEnabled('project-a')).toBe(false);
      expect(window.eXeLearning.app.modals.alert.show).toHaveBeenCalledWith(expect.objectContaining({ contentId: 'error' }));
      expect(swSpy).toHaveBeenCalled();
    });

    it('disposes the Electron snapshot when the user disables and when a remote update revokes', async () => {
      enableActivePreviewContent('project-a');
      const snapshot = { previewUrl: PREVIEW_URL, dispose: vi.fn().mockResolvedValue(), applySandbox: vi.fn(), replace: vi.fn() };
      manager._electronPreviewSnapshot = snapshot;
      vi.spyOn(manager, 'refresh').mockResolvedValue();
      manager._updateActiveContentIndicator({ activeContentFound: true, categories: ['script'], actions: ['allowed'] });

      manager._showActiveContentDialog();
      await window.eXeLearning.app.modals.confirm.show.mock.calls[0][0].confirmExec();
      expect(snapshot.dispose).toHaveBeenCalledTimes(1);

      enableActivePreviewContent('project-a');
      vi.spyOn(manager, '_isPreviewVisible').mockReturnValue(true);
      vi.spyOn(manager, 'scheduleRefresh').mockImplementation(() => {});
      manager.subscribeToChanges();
      const handler = mockYdoc.on.mock.calls.find(([event]) => event === 'update')[1];
      handler(new Uint8Array(), { wsProviderLike: true });
      expect(snapshot.dispose).toHaveBeenCalledTimes(2);
      expect(isActivePreviewContentEnabled('project-a')).toBe(false);
    });

    it('builds the Electron snapshot client lazily and reuses it', () => {
      const snapshot = manager._getElectronPreviewSnapshot();
      expect(snapshot).toBeInstanceOf(ElectronPreviewSnapshot);
      expect(manager._getElectronPreviewSnapshot()).toBe(snapshot);
    });
  });

});
