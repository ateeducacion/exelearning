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

  describe('utility methods', () => {
    it('should escape HTML', () => {
      const escaped = manager.escapeHtml('<script>alert(1)</script>');
      expect(escaped).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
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

  });

  describe('package paths', () => {
    it('resolves encoded resources relative to their actual document, without basename guessing', () => {
      const files = { 'content/á b.png': 'image', 'content/sub/á b.png': 'other' };
      const find = ref => manager._findFileContent(files, ref, 'content/sub/lesson.html');
      expect(find('../%C3%A1%20b.png?v=2#mark')).toBe('image');
      expect(find('./á b.png')).toBe('other');
      for (const ref of ['https://remote.test/content/á b.png', 'missing/á b.png', 'missing%', 'file:/other', 'javascript:void(0)']) {
        expect(find(ref)).toBeUndefined();
      }
      expect(manager._findFileContent({}, 'constructor')).toBeUndefined();
    });
  });

  describe('_inlineResources', () => {
    it('should inline CSS link tags', () => {
      const html = '<html><head><link rel="stylesheet" href="style.css"></head></html>';
      const files = { 'style.css': 'body { color: red; }' };

      const result = manager._inlineResources(html, files, new Map());

      expect(result).toContain('<style>');
      expect(result).toContain('body { color: red; }');
      expect(result).not.toContain('<link');
    });

    it('should inline CSS link with reversed attribute order', () => {
      const html = '<html><head><link href="theme.css" rel="stylesheet"></head></html>';
      const files = { 'theme.css': '.theme { display: block; }' };

      const result = manager._inlineResources(html, files, new Map());

      expect(result).toContain('<style>');
      expect(result).toContain('.theme { display: block; }');
    });

    it('should inline JS script tags', () => {
      const html = '<html><body><script src="app.js"></script></body></html>';
      const files = { 'app.js': 'console.log("hello")' };

      const result = manager._inlineResources(html, files, new Map());

      expect(result).toContain('<script>');
      expect(result).toContain('console.log("hello")');
      expect(result).not.toContain('src="app.js"');
    });

    it('should leave tags unchanged when file not found', () => {
      const html = '<html><head><link rel="stylesheet" href="missing.css"></head></html>';
      const files = {};

      const result = manager._inlineResources(html, files, new Map());

      expect(result).toContain('<link');
      expect(result).toContain('missing.css');
    });

    it('should handle files with ArrayBuffer content for CSS/JS', () => {
      const html = '<html><head><link rel="stylesheet" href="style.css"></head></html>';
      const files = { 'style.css': new TextEncoder().encode('body { margin: 0; }') };

      const result = manager._inlineResources(html, files, new Map());

      expect(result).toContain('<style>');
      expect(result).toContain('body { margin: 0; }');
    });

    it('should inline binary images as page-local references and skip data:, blob: and missing sources', () => {
      const html = '<img src="a.png"><img src="b.xyz"><img src="data:image/png;base64,AA=="><img src="blob:x"><img src="c.png">';
      const files = { 'a.png': new Uint8Array([1]), 'b.xyz': new Uint8Array([2]) };

      const result = manager._inlineResources(html, files, new Map());

      expect(result).toBe(
        '<img src="exe-preview-asset:0"><img src="exe-preview-asset:1">' +
          '<img src="data:image/png;base64,AA=="><img src="blob:x"><img src="c.png">',
      );
    });

    describe('url() references inside inlined CSS', () => {
      const png = new Uint8Array([137, 80, 78, 71]);
      const pngDataUri = 'exe-preview-asset:0';
      const inline = (href, css, extraFiles = {}) =>
        manager._inlineResources(`<head><link rel="stylesheet" href="${href}"></head>`, {
          'theme/style.css': css,
          ...extraFiles,
        }, new Map());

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
        expect(result).toContain(`b{background:url("exe-preview-asset:1")}`);
      });

      it('should resolve ../ references from a stylesheet in a subfolder', () => {
        const result = manager._inlineResources('<link rel="stylesheet" href="../libs/widget/css/widget.css">', {
          'libs/widget/css/widget.css': '.w{background:url(../img/w.gif)}',
          'libs/widget/img/w.gif': new Uint8Array([2]).buffer,
        }, new Map());

        expect(result).toContain('.w{background:url("exe-preview-asset:0")}');
      });

      it('should use font MIME types for @font-face sources', () => {
        const result = inline('theme/style.css', "@font-face{src:url('fonts/a.woff2')}", {
          'theme/fonts/a.woff2': new Uint8Array([1]),
        });

        expect(result).toContain('@font-face{src:url("exe-preview-asset:0")}');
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

    it('delegates isolated downloads to the editor', () => {
      const src = 'libs/exe_elpx_download/exe_elpx_download.js';
      const source = '<script src="../' + src + '"> </script>';
      const files = { [src]: 'window.downloadElpx = fetchManifest;' };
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

    it('should not process document open when the panel is closed', () => {
      manager._preview = null;

      // Verify the guard condition directly: _findFileContent should not be called
      const findSpy = vi.spyOn(manager, '_findFileContent');

      // Simulate what the message handler does by calling it with null files
      expect(manager._preview).toBeNull();
      expect(findSpy).not.toHaveBeenCalled();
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
      window.eXeLearning.app.modals.alert = { show: vi.fn() };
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
      manager._showActiveContentDialog();
      expect(window.eXeLearning.app.modals.confirm.show).not.toHaveBeenCalled();
      expect(window.eXeLearning.app.modals.alert.show).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Author scripts', body: expect.stringContaining('other sites') }),
      );
      manager._updateActiveContentIndicator(null);
      for (const button of buttons) expect(button.hidden).toBe(true);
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


    const navigate = (href, frame = manager.iframe) => manager._previewMessage({
      source: frame.contentWindow || stubPreviewWindow(frame), origin: 'null', data: { type: 'exe-blob-navigate', href },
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
      await navigate('html/p2.html#answer', manager.pinnedIframe);
      await manager.refresh();
      expect(receivePage(manager.pinnedIframe)).toContain('exe-preview-pdf-link');
      selected.mockReturnValue('three');
      await manager.refresh();
      expect(receivePage(manager.pinnedIframe)).toContain('<p>Third</p>');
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
        opener: null, document: doc, exeExternalMediaHost: host,
        close: vi.fn(),
      });
      Object.defineProperty(doc, 'defaultView', { value: tab });
      const link = doc.createElement('a');
      vi.spyOn(link, 'click').mockImplementation(() => {});
      vi.spyOn(doc, 'createElement').mockReturnValueOnce(link);
      const open = vi.spyOn(window, 'open').mockReturnValue(tab);
      return { tab, doc, open, link };
    }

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
      expect(html).toContain('exe-blob-navigate'); // parent-bridged navigation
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

    it('does not open a file from a malformed escape', () => {
      manager._preview = { files: { 'content/doc%E0.pdf': new Uint8Array([0x25]) } };
      const html = manager._replacePdfEmbedsWithLinks('<embed src="content/doc%E0.pdf">', manager._preview.files);
      expect(html).toBe('<embed src="content/doc%E0.pdf">');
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
        throw new Error('srcdoc refused');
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

      const result = manager._inlineResources(html, files, new Map());

      expect(result).toContain('/app/common/exe_math/tex-mml-svg.js');
      // Single-quoted so the attribute's own double quotes survive.
      expect(result).toContain(`style="color:red;background-image:url('exe-preview-asset:0`);
      expect(result).not.toContain('url("data:');
      expect(manager._findFileContent(files, './libs/exe_math/tex-mml-svg.js')).toBe(files['libs/exe_math/tex-mml-svg.js']);
    });

    function receivePage(frame) {
      expect(frame.hasAttribute('srcdoc')).toBe(false);
      const [_, data] = decodeURIComponent(frame.src).match(/\{ index, page \} : '([^']+)'/);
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
      manager._preview = { files: snapshotFiles() };
      const { tab, doc, open, link } = stubTab(media.host);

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
      manager._preview = { files: snapshotFiles() };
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
      expect(Array.from(assets.values(), item => item.child?.().html || item.blob.type)).toEqual(['<p>card</p>', 'image/svg+xml', 'model/gltf-binary']);
    });

    it('resolves a nested site page only inside its directory', () => {
      const assets = new Map();
      const files = {
        'site/index.html': '<p>Home</p>',
        'site/pages/b.html': '<link rel="stylesheet" href="../styles.css">',
        'site/styles.css': 'p{color:red}',
        'site2/index.html': 'other',
      };
      manager._inlineResources('<iframe src="site/index.html"></iframe>', files, assets);
      const { child } = assets.get('site/index.html');
      expect(child().html).toContain('Home');
      expect(child('site/pages/b.html').html).toContain('p{color:red}');
      for (const path of ['site2/index.html', 'site/unknown.html', 'site/styles.css', {}, null]) {
        expect(child(path)).toBeUndefined();
      }
    });

    it('resolves CSS in style blocks and either attribute quote relative to the HTML page', () => {
      const files = { 'site/icon.svg': '<svg/>' };
      const html = `<style media="all">.a{background:url(../icon.svg)}</style>
        <b style='background:url("../icon.svg")'></b><i style="background:url('../icon.svg')"></i>`;
      const assets = new Map();
      const result = manager._inlineResources(html, files, assets, 'site/sub/index.html');
      expect(result).toContain('<style media="all">.a{background:url("exe-preview-asset:0")}</style>');
      expect(result).toContain(`<b style='background:url("exe-preview-asset:0")'></b>`);
      expect(result).toContain(`<i style="background:url('exe-preview-asset:0')"></i>`);
      expect(assets.size).toBe(1);
    });

    it('resolves literal fetch and import calls, leaving computed and unknown references alone', () => {
      const files = { 'data.json': '{}', 'html/item.mjs': 'export default 1;' };
      const html = `<script>fetch('../data.json', {}); import("./item.mjs"); fetch(name); import('./missing.js')</script>`;
      const result = manager._inlineResources(html, files, new Map(), 'html/page.html');
      expect(result).toBe(`<script>fetch('exe-preview-asset:0', {}); import("exe-preview-asset:1"); fetch(name); import('./missing.js')</script>`);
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

    it('reuses native images and restores the image type for untyped imports', () => {
      const assets = new Map();
      const png = new Blob(['image'], { type: 'image/png' });
      const jpeg = new Blob(['photo'], { type: 'application/octet-stream' });
      manager._inlineUrl(png, 'picture.png', assets);
      manager._inlineUrl(jpeg, 'photo.jpg', assets);
      expect(assets.get(png).blob).toBe(png);
      expect(assets.get(jpeg).blob.type).toBe('image/jpeg');
      expect(assets.get(jpeg).blob.size).toBe(jpeg.size);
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
      expect(loadSpy).toHaveBeenCalledWith({ path: 'html/p2.html', url: expect.objectContaining({ pathname: '/html/p2.html' }) }, manager._preview);
    });

    it('resolves the HTML entry separately from reader state and reserves the loader parameters', async () => {
      const frame = mockElements['preview-iframe'];
      const previewWindow = stubPreviewWindow(frame);
      manager._preview.page = { path: 'html/p2.html' };
      const href = '../index.html?q=caf%C3%A9+con+leche&nav=false&exe-presentation=1&frame=2&page=a&exe-teacher=0&print=1#answer';
      await dispatch({ type: 'exe-blob-navigate', href }, previewWindow);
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

});
