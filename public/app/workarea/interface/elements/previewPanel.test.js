import PreviewPanelManager from './previewPanel.js';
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

function pagePort(frame, init = {}) {
  const data = decodeURIComponent(frame.src).match(/\{ index, page \} : '([^']+)'/)[1];
  const port = { postMessage: vi.fn(), close: vi.fn() };
  const source = frame.contentWindow || stubPreviewWindow(frame);
  frame.ownerDocument.defaultView.dispatchEvent(new MessageEvent('message', {
    data, ports: [port], source, origin: 'null', ...init,
  }));
  return port;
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

    // Match the location stub in vitest.setup.js.
    vi.stubGlobal('origin', location.origin);
    vi.spyOn(document, 'baseURI', 'get').mockReturnValue(location.href);
    vi.stubGlobal('open', vi.fn());
    Object.defineProperty(navigator, 'userActivation', { value: { isActive: true }, configurable: true });
    manager = new PreviewPanelManager();
  });

  afterEach(() => {
    manager.destroy();
    delete navigator.userActivation;
    vi.unstubAllGlobals();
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

      manager.init();

      expect(bindSpy).toHaveBeenCalled();
      expect(subscribeSpy).toHaveBeenCalled();
      expect(resetSpy).toHaveBeenCalled();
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

    it('releases event handlers and cancels pending refreshes on destroy', () => {
      vi.useFakeTimers();
      try {
        manager.bindEvents();
        const toggle = vi.spyOn(manager, 'toggle');
        const refresh = vi.spyOn(manager, 'refresh');
        manager.isOpen = true;
        manager.scheduleRefresh();
        manager.destroy();
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'P', ctrlKey: true, shiftKey: true }));
        manager.refreshButton.click();
        vi.runAllTimers();
        expect(toggle).not.toHaveBeenCalled();
        expect(refresh).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });
  });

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

    it('leaves Escape inside a dialog to the dialog', () => {
      manager.bindEvents();
      manager.isOpen = true;
      const dialog = document.createElement('div');
      dialog.className = 'modal';
      const button = dialog.appendChild(document.createElement('button'));
      document.body.append(dialog);
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      dialog.remove();
      expect(manager.isOpen).toBe(true);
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

  describe('_generatePreviewFiles', () => {
    it('should call SharedExporters.generatePreviewFiles with normalized deps', async () => {
      window.eXeLearning.app.themes = { selected: { name: 'base' } };
      mockBridge.resourceFetcher = null;
      mockBridge.assetManager = null;
      window.SharedExporters.generatePreviewFiles = vi.fn().mockResolvedValue({ success: true, files: {} });

      await manager._generatePreviewFiles();

      expect(window.SharedExporters.generatePreviewFiles).toHaveBeenCalledWith(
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

    it('preserves author markup, reports it and requests native media for a custom theme', async () => {
      window.eXeLearning.app.themes = { selected: { id: 'my-theme', isUserTheme: true } };
      window.SharedExporters.generatePreviewFiles = vi.fn().mockResolvedValue({ success: true, files: {} });
      await manager._generatePreviewFiles();
      const options = window.SharedExporters.generatePreviewFiles.mock.calls[0][4];
      expect(options).toMatchObject({ theme: 'my-theme', nativeMedia: true, nativeImages: true });
      expect(options.previewContentPolicy.allowCustomTheme).toBe(true);
      const html = '<script>run()</script>';
      expect(options.previewContentPolicy.prepare(html)).toMatchObject({ html, activeContentFound: true });
    });
  });

  describe('_injectInlinedNavigationHandler', () => {
    it('leaves phone links to the shared link handler, like mail', () => {
      const result = manager._injectInlinedNavigationHandler('<html><head></head><body></body></html>', 'index.html');
      expect(result).toContain('mailto:|tel:');
    });

    it('follows a page link whose click a script of the page cancelled, and nothing else', () => {
      const result = manager._injectInlinedNavigationHandler('<html><body></body></html>', 'index.html');
      const listen = vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
      const post = vi.spyOn(window.parent, 'postMessage').mockImplementation(() => {});
      const navigate = vi.fn();
      vi.stubGlobal('__exeNavigate', navigate);
      try {
        // The script the page carries, run here in place of the frame.
        new Function(result.match(/<script>([\s\S]+)<\/script>/)[1])();
        const listener = listen.mock.calls.find(([type]) => type === 'click')[1];
        const links = document.createElement('p');
        // A theme closes its menu on a narrow screen by cancelling the click and assigning the location.
        links.innerHTML = '<a href="html/next.html">Page</a><a href="../index.htm?nav=false#top">Page</a>' +
          '<a href="resources/photo.png">Lightbox</a><a href="resources/guide.pdf">File</a>' +
          '<a href="https://example.org/a.html">Site</a><a href="#top">Top</a>';
        for (const link of links.children) listener({ target: link, defaultPrevented: true, preventDefault: vi.fn() });
        expect(navigate.mock.calls).toEqual([['html/next.html'], ['../index.htm?nav=false#top']]);
        expect(post).not.toHaveBeenCalled();
        expect(links.children[4].hasAttribute('target')).toBe(false);
      } finally {
        vi.unstubAllGlobals();
        listen.mockRestore();
        post.mockRestore();
      }
    });

    it('should inject script before closing body tag', () => {
      const html = '<html><body><p>hello</p></body></html>';
      const result = manager._injectInlinedNavigationHandler(html, 'index.html');

      expect(result).toContain('__exeNavigate');
      expect(result.indexOf('__exeNavigate')).toBeLessThan(result.indexOf('</body>'));
    });

    it('should append script when body tag is missing', () => {
      const html = '<html><head></head></html>';
      const result = manager._injectInlinedNavigationHandler(html, 'index.html');

      expect(result).toContain('__exeNavigate');
      expect(result).toMatch(/<\/script>\s*$/);
    });

    it('should set external links to open directly in new tab', () => {
      const html = '<html><body></body></html>';
      const result = manager._injectInlinedNavigationHandler(html, 'index.html');

      expect(result).toContain('setAttribute');
      expect(result).toContain('noopener noreferrer external');
      expect(result).not.toContain('exe-preview-open-external');
    });

    it('resolves XHTML and query-only links as pages and only opens known files with activation', () => {
      const viewer = { files: { 'dir/test.xhtml': 'hello', 'clip.mp4': 'movie' }, page: { path: 'dir/test.xhtml' } };
      const show = vi.spyOn(manager, '_loadInlinedPage').mockImplementation(() => {});
      const open = vi.spyOn(manager, '_openPreviewDocument').mockImplementation(() => {});
      for (const href of ['test.xhtml?q=test#end', '?q=test#end']) {
        manager._navigateInlinedPage(viewer, href);
      }
      expect(show).toHaveBeenCalledTimes(2);
      expect(show).toHaveBeenCalledWith({ path: 'dir/test.xhtml', url: new URL('https://preview.invalid/dir/test.xhtml?q=test#end') }, viewer);
      const activation = { isActive: false };
      vi.stubGlobal('navigator', { userActivation: activation });
      try {
        manager._navigateInlinedPage(viewer, '../clip.mp4');
        activation.isActive = true;
        manager._navigateInlinedPage(viewer, 'blob:null/unknown');
        manager._navigateInlinedPage(viewer, '../clip.mp4');
        expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'clip.mp4' }), window);
      } finally {
        vi.unstubAllGlobals();
      }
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
    it('escapes HTML in error messages', () => {
      const inject = vi.spyOn(manager, 'injectHtmlToIframe');
      manager.showError('<script>alert(1)</script>');
      expect(inject.mock.calls[0][0]).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    });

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
      frame.ownerDocument.defaultView.close = vi.fn();
      const tab = { frame, files: { 'index.html': '<p>page</p>' } };
      manager._inlinedTabs.set(frame.ownerDocument.defaultView, tab);
      const request = { source, origin: 'null', data: { type: 'exe-download-elpx' } };
      await manager._previewMessage(request, tab);
      userActivation.isActive = true;
      await manager._previewMessage({ ...request, source: {} }, tab);
      await manager._previewMessage({ ...request, origin: location.origin }, tab);
      expect(save).not.toHaveBeenCalled();
      await manager._previewMessage(request, tab);
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('should handle ELPX download request from preview', async () => {
      manager.bindEvents();
      manager._preview = { files: { 'index.html': '<p>page</p>' } };
      const mockExport = vi.fn().mockResolvedValue();
      window.eXeLearning.app.project.exportToElpxViaYjs = mockExport;
      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);

      const event = new MessageEvent('message', {
        data: { type: 'exe-download-elpx' },
        origin: 'null', source: previewSource,
      });
      window.dispatchEvent(event);

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockExport).toHaveBeenCalledWith({ saveAs: true });
    });

    it('should show error when exportToElpxViaYjs not available', async () => {
      manager.bindEvents();
      manager._preview = { files: { 'index.html': '<p>page</p>' } };
      window.eXeLearning.app.project.exportToElpxViaYjs = undefined;
      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);

      // Mock alert
      const originalAlert = window.alert;
      window.alert = vi.fn();

      const event = new MessageEvent('message', {
        data: { type: 'exe-download-elpx' },
        origin: 'null', source: previewSource,
      });
      window.dispatchEvent(event);

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(window.alert).toHaveBeenCalled();

      window.alert = originalAlert;
    });

    it('should handle ELPX export error', async () => {
      manager.bindEvents();
      manager._preview = { files: { 'index.html': '<p>page</p>' } };
      window.eXeLearning.app.project.exportToElpxViaYjs = vi.fn().mockRejectedValue(new Error('Export failed'));
      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);

      const originalAlert = window.alert;
      window.alert = vi.fn();

      const event = new MessageEvent('message', {
        data: { type: 'exe-download-elpx' },
        origin: 'null', source: previewSource,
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
      manager._preview = { files: {
        'index.html': '<html></html>',
        'content/resources/document.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      } };
    });

    it('should open PDF in PDF.js viewer wrapper', async () => {
      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);
      const event = new MessageEvent('message', {
        data: {
          type: 'exe-blob-open-document',
          href: 'content/resources/document.pdf',
          currentPage: 'index.html',
        },
        origin: 'null', source: previewSource,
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

    it('releases the PDF and its viewer together after the new tab has opened', () => {
      vi.useFakeTimers();
      try {
        URL.createObjectURL.mockReturnValueOnce('blob:pdf').mockReturnValueOnce('blob:viewer');
        const path = 'content/resources/document.pdf';
        manager._openPreviewDocument({ path, content: manager._preview.files[path] }, window);
        expect(mockOpen).toHaveBeenCalledWith('blob:viewer', '_blank', 'noopener,noreferrer');
        expect(URL.revokeObjectURL).not.toHaveBeenCalled();
        vi.advanceTimersByTime(60000);
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:viewer');
        expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:pdf');
      } finally {
        vi.useRealTimers();
      }
    });

    it('should open non-PDF documents as direct blob URL', async () => {
      manager._preview.files['content/resources/spreadsheet.xlsx'] = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);

      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);
      const event = new MessageEvent('message', {
        data: {
          type: 'exe-blob-open-document',
          href: 'content/resources/spreadsheet.xlsx',
          currentPage: 'index.html',
        },
        origin: 'null', source: previewSource,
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
      manager._preview.files['content/resources/document.pdf'] = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

      const previewSource = stubPreviewWindow(mockElements['preview-iframe']);
      const event = new MessageEvent('message', {
        data: {
          type: 'exe-blob-open-document',
          href: '../content/resources/document.pdf',
          currentPage: 'html/page1.html',
        },
        origin: 'null', source: previewSource,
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
        origin: 'null', source: previewSource,
      });
      window.dispatchEvent(event);

      await new Promise(resolve => setTimeout(resolve, 10));
      expect(mockOpen).not.toHaveBeenCalled();
    });

    it('ignores a document message after the preview has closed', async () => {
      const source = stubPreviewWindow(mockElements['preview-iframe']);
      manager._preview = null;
      await manager._previewMessage({ source, origin: 'null', data: { type: 'exe-blob-open-document', href: 'doc.pdf' } });
      expect(mockOpen).not.toHaveBeenCalled();
    });
  });

  describe('external media in the opaque preview', () => {
    const EMBED = '<iframe src="https://www.youtube.com/embed/abc" width="560" height="315"></iframe>';
    const pages = () => ({
      'index.html': new TextEncoder().encode(`<html><head><title>1</title></head><body>${EMBED}</body></html>`),
      'html/p2.html': new TextEncoder().encode(`<html><head><title>2</title></head><body>${EMBED}</body></html>`),
      'theme/style.css': new TextEncoder().encode('body{color:red}'),
    });
    let media;
    let generated;

    beforeEach(() => {
      window.eXeLearning.app.runtimeConfig = { isEmbedded: false };
      window.eXeLearning.app.getBasePath = () => '';
      window.eXeLearning.app.modals.alert = { show: vi.fn() };
      media = stubExternalMedia();
      vi.spyOn(manager, '_generatePreviewFiles').mockImplementation(async () => {
        generated = pages();
        return { success: true, files: generated };
      });
    });

    it('prepares the child in memory, one script tag per page, and no provider frame left to load', async () => {
      await manager.refresh();

      const prepared = manager._preview.files;
      expect(prepared[MEDIA_CHILD_PATH]).toBe(MEDIA_CHILD_SOURCE);
      const root = snapshotEntryText(prepared['index.html']);
      expect(root).toContain(`<script src="${MEDIA_CHILD_PATH}"></script>`);
      expect(root).toContain(deferred(EMBED));
      expect(root).not.toContain(EMBED);
      const nested = snapshotEntryText(prepared['html/p2.html']);
      expect(nested).toContain(`<script src="../${MEDIA_CHILD_PATH}"></script>`);
      expect(nested).toContain(deferred(EMBED));
      expect(prepared['theme/style.css']).toBe(generated['theme/style.css']);
    });

    it('attaches the host to the slide-out frame, with a panel above it, before the frame navigates', async () => {
      const load = vi.spyOn(manager, '_loadInlinedPage');
      await manager.refresh();
      expect(media.host.attach.mock.invocationCallOrder[0]).toBeLessThan(load.mock.invocationCallOrder[0]);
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
      await manager.refresh();
      manager.isPinned = true;
      await manager.refresh();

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
      await manager.refresh();
      await manager.refresh();
      await manager.refresh();

      expect(media.attachments).toHaveLength(3);
      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
      expect(media.attachments[1].detach).toHaveBeenCalledOnce();
      expect(media.attachments[2].detach).not.toHaveBeenCalled();
      // One container, reused; and the child is read from the editor once.
      expect(mockElements.previewsidenav.querySelectorAll('.preview-media-panel')).toHaveLength(1);
      expect(media.fetchSpy).toHaveBeenCalledOnce();
      expect(media.fetchSpy.mock.calls[0][0]).toContain('/app/common/exe_external_media/dist/exe-external-media-child.min.js');
    });

    it('detaches when the slide-out panel closes', async () => {
      await manager.refresh();

      manager.close();

      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
    });

    it('detaches on destroy, and only once', async () => {
      await manager.refresh();

      manager.destroy();
      manager.destroy();

      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
    });

    it('still shows the isolated preview when the bundles cannot be loaded, and tries again next time', async () => {
      media.fetchSpy.mockRejectedValueOnce(new Error('offline'));

      await manager.refresh();

      expect(manager._preview.files).toBe(generated);
      expect(media.host.attach).not.toHaveBeenCalled();
      expect(mockElements['preview-iframe'].src).toMatch(/^data:text/);
      expect(window.eXeLearning.app.modals.alert.show).not.toHaveBeenCalled();

      await manager.refresh();

      expect(manager._preview.files[MEDIA_CHILD_PATH]).toBe(MEDIA_CHILD_SOURCE);
      expect(media.host.attach).toHaveBeenCalledOnce();
    });

    it('leaves no host answering a frame whose snapshot has no child', async () => {
      await manager.refresh();
      media.host.attach.mockImplementationOnce(() => {
        throw new Error('host refused');
      });

      await manager.refresh();

      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
      expect(manager._preview.files).toBe(generated);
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
      window.eXeLearning.app.modals.alert = { show: vi.fn(), modalElement: document.createElement('div') };
      media = stubExternalMedia();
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
          expect(button.disabled).toBe(false);
        }
      }
      manager.bindEvents();
      const { modalElement } = window.eXeLearning.app.modals.alert;
      for (const button of buttons) {
        const focus = vi.spyOn(button, 'focus');
        button.click();
        expect(focus).not.toHaveBeenCalled();
        modalElement.dispatchEvent(new Event('hidden.bs.modal'));
        modalElement.dispatchEvent(new Event('hidden.bs.modal'));
        expect(focus).toHaveBeenCalledOnce();
      }
      expect(window.eXeLearning.app.modals.confirm.show).not.toHaveBeenCalled();
      expect(window.eXeLearning.app.modals.alert.show).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Author scripts', body: expect.stringMatching(/without direct access to the editor.*other sites/) }),
      );
      manager._updateActiveContentIndicator(null);
      for (const button of buttons) expect(button.hidden).toBe(true);
    });

    it('does not refocus a shield from a closed preview', () => {
      manager.bindEvents();
      const focus = vi.spyOn(manager.activeContentButton, 'focus');
      manager.activeContentButton.click();
      manager.close();
      window.eXeLearning.app.modals.alert.modalElement.dispatchEvent(new Event('hidden.bs.modal'));
      expect(focus).not.toHaveBeenCalled();
    });

    it.each([
      { mode: 'server' }, { mode: 'static' }, { mode: 'server', isEmbedded: true }, { mode: 'static', isEmbedded: true },
    ])('isolates the first refresh without a grant or server snapshot %o', async runtime => {
      window.eXeLearning.app.runtimeConfig = runtime;
      const generate = vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      await manager.refresh();
      expect(generate).toHaveBeenCalledOnce();
      expect(manager.iframe.getAttribute('sandbox')).toBe(OPAQUE_SANDBOX);
      expect(manager.iframe.src).toMatch(/^data:text\/html/);
      expect(receivePage(manager.iframe)).toContain('window.marker=1');
      expect(media.fetchSpy).toHaveBeenCalledOnce();
    });


    const navigate = href => manager._navigateInlinedPage(manager._preview, href);

    it('indexes dynamic images once per export and keeps page-specific assets private', async () => {
      manager.bindEvents();
      const first = new Blob(['one'], { type: 'image/png' });
      const second = new Blob(['two'], { type: 'image/png' });
      const image = 'content/resources/random.png';
      vi.spyOn(manager, '_generatePreviewFiles')
        .mockResolvedValueOnce({ success: true, files: { ...snapshotFiles(), [image]: first } })
        .mockResolvedValueOnce({ success: true, files: { ...snapshotFiles(), [image]: second } });
      const inject = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {});
      await manager.refresh();
      const ownKeys = vi.fn(Reflect.ownKeys);
      manager._preview.files = new Proxy(manager._preview.files, { ownKeys });
      await navigate('html/p2.html');
      const [, , front, initial] = inject.mock.calls[0];
      const [, , next, nested] = inject.mock.calls[1];
      expect(ownKeys).not.toHaveBeenCalled();
      expect(nested.images).toBe(initial.images);
      expect(nested.images).toEqual([[image, 0]]);
      expect(front.size).toBe(2);
      expect(next.size).toBe(1);
      expect(next.get(first).blob).toBe(first);
      await manager.refresh();
      const [, , edited] = inject.mock.calls[2];
      expect(edited.has(first)).toBe(false);
      expect(edited.get(second).blob).toBe(second);
    });

    it('keeps the reader position when pinning, unpinning and refreshing during an export', async () => {
      manager.bindEvents();
      const generate = vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      await manager.open();
      await navigate('html/p2.html?q=term&frame=2#one');
      await navigate('#two');
      await manager.pin();
      expect(receivePage(manager.pinnedIframe)).toContain('exe-preview-pdf-link');
      expect(new URL(manager.pinnedIframe.src).hash).toBe('#two');
      manager.unpin();
      expect(receivePage(manager.iframe)).toContain('exe-preview-pdf-link');
      const pending = manager.refresh();
      await manager.pin();
      manager.unpin();
      await pending;
      const url = new URL(manager.iframe.src);
      expect(url.hash).toBe('#two');
      expect(url.search).toBe('?exe-teacher=1&q=term');
      expect(receivePage(manager.iframe)).toContain('exe-preview-pdf-link');
      expect(manager.pinnedIframe.src).toBe('about:blank');
      expect(generate).toHaveBeenCalledTimes(2);
    });

    it('follows page IDs across renames and reordering, dropping a deleted page even when its path is reused', async () => {
      manager.bindEvents();
      const snapshot = (ids, paths) => ({
        success: true, pagePaths: new Map(ids.map((id, i) => [id, paths[i]])),
        files: Object.fromEntries(paths.map((path, i) => [path, '<p>' + ids[i] + '</p>'])),
      });
      const generate = vi.spyOn(manager, '_generatePreviewFiles');
      const start = 'index.html';
      const second = 'html/part/sound.html';
      const renamed = 'html/other.html';
      generate.mockResolvedValueOnce(snapshot(['first', 'sound'], [start, second]));
      await manager.open();
      await navigate(second + '?nav=false#answer');
      generate.mockResolvedValueOnce(snapshot(['first', 'sound'], [start, renamed]));
      await manager.refresh();
      expect(receivePage(manager.iframe)).toContain('<p>sound</p>');
      expect(new URL(manager.iframe.src).hash).toBe('#answer');
      generate.mockResolvedValueOnce(snapshot(['sound', 'first'], [start, second]));
      await manager.refresh();
      expect(receivePage(manager.iframe)).toContain('<p>sound</p>');
      await navigate(second);
      await navigate('../../index.html');
      expect(receivePage(manager.iframe)).toContain('<p>sound</p>');
      generate.mockResolvedValueOnce(snapshot(['first', 'sound'], [start, renamed]));
      await manager.refresh();
      await navigate(renamed + '#removed');
      generate.mockResolvedValueOnce(snapshot(['first', 'replacement'], [start, renamed]));
      await manager.refresh();
      expect(receivePage(manager.iframe)).toContain('<p>first</p>');
      expect(new URL(manager.iframe.src).hash).toBe('');
    });

    it('distinguishes a new editor selection from reading another page in the preview', async () => {
      manager.bindEvents();
      const selected = vi.fn().mockReturnValue('home');
      mockProject.structure = { getSelectNodeNavId: selected };
      const pagePaths = new Map([['home', 'index.html'], ['two', 'html/p2.html'], ['three', 'html/three.html']]);
      const files = { ...snapshotFiles(), 'html/three.html': '<p>Third</p>' };
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files, pagePaths });
      await manager.open();
      await manager.pin();
      await navigate('html/p2.html#answer');
      await manager.refresh();
      expect(receivePage(manager.pinnedIframe)).toContain('exe-preview-pdf-link');
      selected.mockReturnValue('three');
      await manager.refresh();
      expect(receivePage(manager.pinnedIframe)).toContain('<p>Third</p>');
      expect(new URL(manager.pinnedIframe.src).hash).toBe('');
    });

    it('follows a newly selected page when the pending export does not include it yet', async () => {
      manager.bindEvents();
      const selected = vi.fn().mockReturnValue('home');
      mockProject.structure = { getSelectNodeNavId: selected };
      const pagePaths = new Map([['home', 'index.html'], ['two', 'html/p2.html']]);
      const first = { success: true, files: snapshotFiles(), pagePaths };
      const pending = Promise.withResolvers();
      vi.spyOn(manager, '_generatePreviewFiles')
        .mockResolvedValueOnce(first)
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue({
          success: true,
          files: { ...first.files, 'html/new.html': '<p>New lesson</p>' },
          pagePaths: new Map([...pagePaths, ['new', 'html/new.html']]),
        });
      await manager.open();
      await manager.pin();
      await navigate('html/p2.html#answer');

      const refreshing = manager.refresh();
      selected.mockReturnValue('new');
      await manager.refresh();
      pending.resolve(first);
      await refreshing;
      expect(receivePage(manager.pinnedIframe)).toContain('<p>New lesson</p>');
      expect(new URL(manager.pinnedIframe.src).hash).toBe('');
    });

    it('drops the previous position on a document swap without an explicit UI reset', async () => {
      manager.bindEvents();
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      await manager.open();
      await navigate('html/p2.html');
      const next = { on: vi.fn(), off: vi.fn() };
      mockDocumentManager.ydoc = next;
      await manager.refresh();
      expect(receivePage(manager.iframe)).toContain('window.marker=1');
      expect(mockYdoc.off).toHaveBeenCalledOnce();
      expect(next.on).toHaveBeenCalledOnce();
    });

    it('switches document subscriptions and starts the next project without waiting for the old export', async () => {
      const unsubscribe = vi.fn();
      mockBridge.onStructureChange.mockReturnValue(unsubscribe);
      const old = Promise.withResolvers();
      vi.spyOn(manager, '_generatePreviewFiles').mockReturnValueOnce(old.promise)
        .mockResolvedValue({ success: true, files: { 'index.html': '<p>New project</p>' } });
      const pending = manager.open();
      manager.resetToDefaultState();
      const next = { on: vi.fn(), off: vi.fn() };
      mockProject._yjsBridge = { onStructureChange: vi.fn(), documentManager: { ydoc: next } };
      await manager.open();
      expect(unsubscribe).toHaveBeenCalledOnce();
      expect(mockYdoc.off).toHaveBeenCalledWith('update', expect.any(Function));
      expect(next.on).toHaveBeenCalledWith('update', expect.any(Function));
      expect(receivePage(manager.iframe)).toContain('New project');
      old.resolve({ success: true, files: snapshotFiles() });
      await pending;
      expect(media.attachments).toHaveLength(1);
      expect(media.attachments[0].detach).not.toHaveBeenCalled();
    });

    it.each(['resolve', 'reject'])('ignores a stale media load on %s after replacement', async outcome => {
      const delayed = Promise.withResolvers();
      media.fetchSpy.mockReturnValueOnce(delayed.promise);
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      const old = manager.open();
      await vi.waitFor(() => expect(media.fetchSpy).toHaveBeenCalledOnce());
      manager.resetToDefaultState();
      await manager.open();
      if (outcome === 'resolve') delayed.resolve({ ok: true, text: async () => MEDIA_CHILD_SOURCE });
      else delayed.reject(new Error('old load failed'));
      await old;
      expect(media.attachments).toHaveLength(1);
      expect(media.attachments[0].detach).not.toHaveBeenCalled();
      expect(receivePage(manager.iframe)).toContain('window.marker=1');
    });

    function stubTab(host) {
      const doc = document.implementation.createHTMLDocument();
      doc.body.innerHTML = '<div id="preview-media"></div>';
      const tab = Object.assign(new EventTarget(), {
        opener: null, document: doc, exeExternalMediaHost: host, setTimeout, clearTimeout,
        close: vi.fn(),
      });
      Object.defineProperty(doc, 'defaultView', { value: tab });
      const link = doc.createElement('a');
      vi.spyOn(link, 'click').mockImplementation(() => {});
      vi.spyOn(doc, 'createElement').mockReturnValueOnce(link);
      const open = vi.spyOn(window, 'open').mockReturnValue(tab);
      return { tab, doc, open, link };
    }

    it.each([
      [
        'https://moodle.example/mod/exelearning/editor/index.php?id=12',
        'https://moodle.example/mod/exelearning/editor/static.php/12',
        'https://moodle.example/mod/exelearning/editor/static.php/12/',
      ],
      ['about:srcdoc', '/editor', 'https://drive.example/editor/'],
      ['about:srcdoc', '.', 'https://drive.example/editor/'],
    ])('resolves the detached viewer from %s with editor base %s (#2770)', async (url, base, root) => {
      vi.stubGlobal('location', new URL(url));
      vi.stubGlobal('origin', new URL(root).origin);
      vi.spyOn(document, 'baseURI', 'get').mockReturnValue(url === 'about:srcdoc' ? root : url);
      window.eXeLearning.app.getBasePath = () => base;
      manager.bindEvents();
      manager._preview = { files: snapshotFiles() };
      const { tab, doc, link } = stubTab(media.host);
      manager.extractToNewTab();
      expect(link.getAttribute('href')).toBe(root + 'app/preview.html');

      const ready = { data: 'exe-preview-tab-ready', source: tab };
      await manager._previewMessage({ ...ready, origin: 'null' });
      expect(doc.querySelector('iframe')).toBeNull();
      await manager._previewMessage({ ...ready, origin: new URL(root).origin });
      expect(receivePage(doc.querySelector('iframe'))).toContain('window.marker=1');
      tab.dispatchEvent(new Event('pagehide'));
    });

    it('captures the position at extraction and ignores a late player in a closed tab', async () => {
      manager.bindEvents();
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      await manager.open();
      await navigate('html/p2.html#task');
      const { tab, doc } = stubTab();
      manager.extractToNewTab();
      await navigate('../index.html');
      await manager._previewMessage({ data: 'exe-preview-tab-ready', source: tab, origin: location.origin });
      const frame = doc.querySelector('iframe');
      expect(receivePage(frame)).toContain('exe-preview-pdf-link');
      expect(new URL(frame.src).hash).toBe('#task');
      tab.closed = true;
      tab.exeExternalMediaHost = media.host;
      doc.head.querySelector('script').onload();
      await Promise.resolve();
      expect(media.host.attach).toHaveBeenCalledOnce();
      tab.dispatchEvent(new Event('pagehide'));
      expect(manager._inlinedTabs.size).toBe(0);
    });

    it('consumes pending edits when an export starts and still refreshes for later edits', async () => {
      vi.useFakeTimers();
      try {
        manager.isOpen = true;
        const generate = vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
        manager.scheduleRefresh();
        await manager.refresh();
        await vi.advanceTimersByTimeAsync(manager.refreshDebounceDelay);
        expect(generate).toHaveBeenCalledOnce();
        manager.scheduleRefresh();
        await vi.advanceTimersByTimeAsync(manager.refreshDebounceDelay);
        expect(generate).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('coalesces overlapping refreshes and shows the most recent export', async () => {
      manager.isOpen = true;
      const files = snapshotFiles();
      files['index.html'] = '<p>Latest edit</p>';
      files['content/resources/picture.png'] = new Blob(['image'], { type: 'image/png' });
      const generate = vi.spyOn(manager, '_generatePreviewFiles')
        .mockResolvedValueOnce({ success: true, files: snapshotFiles() })
        .mockResolvedValue({ success: true, files });
      await Promise.all([manager.refresh(), manager.refresh(), manager.refresh()]);
      expect(generate).toHaveBeenCalledTimes(2);
      expect(receivePage(manager.iframe)).toContain('Latest edit');
    });

    it('discards an old snapshot if the project changes while rendering', async () => {
      vi.spyOn(manager, '_generatePreviewFiles').mockImplementation(async () => {
        manager._endOpaquePreview();
        return { success: true, files: snapshotFiles() };
      });
      const inject = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {});
      await manager.refresh();
      expect(inject).not.toHaveBeenCalled();
    });

    it('sandboxes both frames WITHOUT allow-same-origin before the inlined document loads', async () => {
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      const iframe = mockElements['preview-iframe'];
      const inject = vi.spyOn(manager, 'injectHtmlToIframe');
      await manager.refresh();
      expect(iframe.getAttribute('sandbox')).toBe(OPAQUE_SANDBOX);
      expect(iframe.hasAttribute('srcdoc')).toBe(false);
      expect(iframe.src).not.toContain('window.marker');
      const html = inject.mock.calls[0][0];
      expect(html).toContain('window.marker=1'); // author script intact — the origin boundary is the control
      expect(html).toContain('<style>'); // stylesheet inlined: nothing is fetched from the editor origin
      expect(html).toContain('exe-preview-asset:0');
      expect([...inject.mock.calls[0][2].values()][0].blob.type).toBe('image/png');
      expect(html).toContain('__exeNavigate'); // parent-bridged navigation
      expect(global.URL.createObjectURL).not.toHaveBeenCalled(); // and no editor-origin blob anywhere
    });

    it.each([
      [{ success: true, files: { 'x.html': 'x' } }, 'No index.html'],
      [{ success: false, error: 'exporter exploded' }, 'exporter exploded'],
    ])('reports an invalid export without rendering any author content', async (result, message) => {
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue(result);
      await manager.refresh();
      expect(receivePage(manager.iframe)).toContain(message);
      expect(manager._preview).toBeNull();
      expect(media.host.attach).not.toHaveBeenCalled();
    });

    it('navigating with no inlined files logs and does nothing', () => {
      manager._preview = null;
      const inject = vi.spyOn(manager, 'injectHtmlToIframe');
      expect(() => manager._loadInlinedPage({ path: 'html/p2.html' })).not.toThrow();
      expect(inject).not.toHaveBeenCalled();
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

      await manager.refresh();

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
      manager._loadInlinedPage({ path: 'html/p2.html' });
      const nested = inject.mock.calls[1][0];
      expect(nested).toContain(MEDIA_CHILD_SOURCE);
      expect(nested).not.toContain(`src="../${MEDIA_CHILD_PATH}"`);
    });

    it('stops answering the opaque document when the browser transport fails', async () => {
      vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {
        throw new Error('Document initialization failed');
      });
      const report = vi.spyOn(manager, 'showError').mockImplementation(() => {});
      await manager.refresh();
      expect(report).toHaveBeenCalledOnce();

      expect(media.attachments).toHaveLength(1);
      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
    });

    it('navigates inside the opaque document and turns PDF embeds into links the editor opens', () => {
      manager._preview = { files: snapshotFiles() };
      const inject = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {});

      manager._loadInlinedPage({ path: 'html/p2.html' });

      const html = inject.mock.calls[0][0];
      expect(html).toContain('exe-preview-pdf-link');
      expect(html).toContain('href="../content/doc.pdf"');
      expect(html).toContain('doc.pdf</a>');
      expect(html).not.toContain('<object');
      expect(html).not.toContain('data-exe-pdf-src="'); // a blob: URL is unreachable from an opaque origin
      expect(global.URL.createObjectURL).not.toHaveBeenCalled();
      expect(manager._preview.page.path).toBe('html/p2.html');
    });

    it('leaves a PDF embed alone when its file is not part of the snapshot', () => {
      const files = snapshotFiles();
      delete files['content/doc.pdf'];
      manager._preview = { files };
      const inject = vi.spyOn(manager, 'injectHtmlToIframe').mockImplementation(() => {});

      manager._loadInlinedPage({ path: 'html/p2.html' });

      expect(inject.mock.calls[0][0]).toContain('<object data="../content/doc.pdf"');
    });

    function receivePage(frame) {
      expect(frame.hasAttribute('srcdoc')).toBe(false);
      const port = pagePort(frame);
      const payload = port.postMessage.mock.calls[0][0];
      if (payload.state === undefined) expect(port.close).toHaveBeenCalledOnce();
      else expect(port.onmessage).toEqual(expect.any(Function));
      return payload.html;
    }

    it('opens only a sandboxed frame in the trusted tab, independent of the panel until the project closes', async () => {
      manager.bindEvents();
      manager._preview = { files: snapshotFiles() };
      const { tab, doc, open, link } = stubTab(media.host);

      await manager.extractToNewTab();

      expect(open).toHaveBeenCalledWith('', '_blank');
      expect(link.getAttribute('href')).toBe(location.origin + '/app/preview.html');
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
      expect(media.host.attach).toHaveBeenCalledWith(frame, expect.objectContaining({ inline: true, policy: { strict: true } }));
      expect(pagePort(frame, { source: {} }).postMessage).not.toHaveBeenCalled();
      expect(pagePort(frame, { origin: 'https://example.org' }).postMessage).not.toHaveBeenCalled();
      expect(frame.src).toBe(first);
      const port = pagePort(frame);
      expect(port.postMessage.mock.calls[0][0].html).toContain('window.marker=1');
      manager.close();
      expect(tab.close).not.toHaveBeenCalled();
      port.onmessage({ data: { href: 'html/p2.html' }, ports: [] });
      expect(receivePage(frame)).toContain('exe-preview-pdf-link');

      manager._endOpaquePreview();
      expect(tab.close).toHaveBeenCalledOnce();
      tab.dispatchEvent(new Event('pagehide'));
      expect(media.attachments[0].detach).toHaveBeenCalledOnce();
    });

    it('opens the same isolated frame offline without fetching a tab host', async () => {
      manager.bindEvents();
      manager._preview = { files: snapshotFiles() };
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      const doc = document.implementation.createHTMLDocument();
      Object.defineProperty(doc, 'URL', { value: 'about:blank' });
      const tab = Object.assign(new EventTarget(), { document: doc, opener: window, close: vi.fn(), setTimeout, clearTimeout });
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
      manager._preview = { files: snapshotFiles() };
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

    it('drops an export if a detached host never answers', () => {
      vi.useFakeTimers();
      try {
        manager._preview = { files: snapshotFiles() };
        const tab = { document: { createElement: () => ({ click: vi.fn() }) } };
        vi.spyOn(window, 'open').mockReturnValue(tab);
        manager.extractToNewTab();
        expect(manager._inlinedTabs.has(tab)).toBe(true);
        vi.advanceTimersByTime(30000);
        expect(manager._inlinedTabs.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('stops the old frame even when pinning during refresh', async () => {
      const generate = vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      await manager.refresh();
      const pending = manager.refresh();
      await manager.pin();
      await pending;
      expect(manager.iframe.src).toBe('about:blank');
      expect(manager.panel.querySelector('.preview-loading')).toBeNull();
      expect(manager.pinnedContainer.querySelector('.preview-loading')).toBeNull();
      expect(receivePage(manager.pinnedIframe)).toContain('window.marker=1');
      expect(generate).toHaveBeenCalledTimes(2);
    });

    it('reuses the inlined snapshot and unloads the old frame when pinning', async () => {
      const generate = vi.spyOn(manager, '_generatePreviewFiles').mockResolvedValue({ success: true, files: snapshotFiles() });
      await manager.refresh();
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
      manager._preview = { files: snapshotFiles() };
      await manager.extractToNewTab();
      expect(open).toHaveBeenCalledOnce();
      expect(manager._inlinedTabs.size).toBe(0);
    });

    it('reports a failed snapshot once, without retrying or falling back to the editor origin', async () => {
      manager._preview = { files: { stale: 'x' } };
      const render = vi.spyOn(manager, '_generatePreviewFiles').mockRejectedValue(new Error('generation failed'));
      vi.spyOn(manager, '_isPreviewVisible').mockReturnValue(true);
      const report = vi.spyOn(manager, 'showError').mockImplementation(() => {});
      mockElements['preview-iframe'].setAttribute('sandbox', OPAQUE_SANDBOX);

      await manager.refresh();

      expect(render).toHaveBeenCalledOnce();
      expect(report).toHaveBeenCalledWith('generation failed');
      expect(manager._preview).toBeNull();
      expect(mockElements['preview-iframe'].getAttribute('sandbox')).toBe(OPAQUE_SANDBOX);
    });

    it('a remote-origin update unloads the old document and schedules a fresh isolated preview', () => {
      vi.spyOn(manager, '_isPreviewVisible').mockReturnValue(true);
      vi.spyOn(manager, 'scheduleRefresh').mockImplementation(() => {});
      const iframe = mockElements['preview-iframe'];
      iframe.setAttribute('sandbox', OPAQUE_SANDBOX);
      iframe.setAttribute('srcdoc', '<script>window.marker=1</script>');
      manager.subscribeToChanges();
      const handler = mockYdoc.on.mock.calls.find(([event]) => event === 'update')[1];

      handler(new Uint8Array(), { wsProviderLike: true });

      expect(iframe.hasAttribute('srcdoc')).toBe(false);
      expect(iframe.getAttribute('sandbox')).toBe(OPAQUE_SANDBOX);
      expect(manager.scheduleRefresh).toHaveBeenCalled();
    });
  });

  describe('message handlers only trust the preview frames', () => {
    beforeEach(() => {
      manager.bindEvents();
      manager._preview = { files: {
        'index.html': '<html></html>',
        'html/p2.html': '<html></html>',
        'content/evil.svg': new TextEncoder().encode('<svg onload="parent.x=1"/>'),
        'content/doc.pdf': new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      } };
    });

    const dispatch = (data, source) => {
      const init = { data, origin: 'null' };
      if (source !== undefined) init.source = source;
      window.dispatchEvent(new MessageEvent('message', init));
      return new Promise(resolve => setTimeout(resolve, 10));
    };

    it('does not open files for an opaque page without a user gesture', async () => {
      const source = stubPreviewWindow(mockElements['preview-iframe']);
      navigator.userActivation.isActive = false;
      const data = { type: 'exe-blob-open-document', href: 'content/doc.pdf' };
      await manager._previewMessage({ data, origin: 'null', source });
      expect(global.open).not.toHaveBeenCalled();
    });

    it('only accepts navigation on the active preview port', () => {
      const frame = manager.iframe;
      manager._loadInlinedPage();
      const loadSpy = vi.spyOn(manager, '_loadInlinedPage').mockImplementation(() => {});
      expect(pagePort(frame, { source: null }).postMessage).not.toHaveBeenCalled();
      expect(pagePort(frame, { source: {} }).postMessage).not.toHaveBeenCalled();
      const port = pagePort(frame);
      port.onmessage({ data: { href: { toString: () => 'html/p2.html' } }, ports: [] });
      expect(loadSpy).not.toHaveBeenCalled();
      port.onmessage({ data: { href: 'html/p2.html' }, ports: [] });
      expect(loadSpy).toHaveBeenCalledWith({ path: 'html/p2.html', url: expect.objectContaining({ pathname: '/html/p2.html' }) }, manager._preview);
    });

    it('resolves the HTML entry separately from reader state and reserves the loader parameters', async () => {
      const frame = mockElements['preview-iframe'];
      manager._loadInlinedPage({ path: 'html/p2.html' });
      const href = '../index.html?q=caf%C3%A9+con+leche&nav=false&exe-presentation=1&frame=2&page=a&exe-teacher=0&print=1#answer';
      pagePort(frame).onmessage({ data: { href }, ports: [] });
      expect(manager._preview.page.path).toBe('index.html');
      const url = new URL(frame.src);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        'exe-teacher': '1', q: 'café con leche', nav: 'false', 'exe-presentation': '1',
      });
      expect(url.hash).toBe('#answer');
    });

    it('ignores a malformed href', async () => {
      const previewWindow = stubPreviewWindow(mockElements['preview-iframe']);
      const loadSpy = vi.spyOn(manager, '_loadInlinedPage').mockImplementation(() => {});
      global.open = vi.fn();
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

});
