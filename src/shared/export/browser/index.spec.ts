import { expect, it } from 'bun:test';
import { Window } from 'happy-dom';
import { unzipSync } from 'fflate';

const browser: Record<string, unknown> = {};
const globals = globalThis as { window?: unknown; document?: unknown };

async function loadBrowserExports() {
    const saved = globals.window;
    try {
        globals.window = browser;
        return await import('./index');
    } finally {
        if (saved === undefined) delete globals.window;
        else globals.window = saved;
    }
}

const api = await loadBrowserExports();
const { generatePreviewFiles, generatePrintPreview } = api;
function editorResources(themes: string[] = []) {
    const empty = async () => new Map<string, Blob>();
    return {
        builtinThemeName: () => 'base',
        fetchBuiltinTheme: async (name: string) => {
            themes.push('builtin/' + name);
            return new Map([['style.css', new Blob(['/* builtin */'])]]);
        },
        fetchTheme: async (name: string) => {
            themes.push('custom/' + name);
            return new Map([['style.css', new Blob(['/* custom */'])]]);
        },
        fetchIdevice: empty,
        fetchBaseLibraries: empty,
        fetchScormFiles: empty,
        fetchLibraryFiles: empty,
        fetchLibraryDirectory: empty,
        fetchSchemas: empty,
        fetchContentCss: async () => new Map([['content/css/base.css', new Blob(['/* base */'])]]),
        fetchGlobalFontFiles: empty,
        fetchExeLogo: async () => null,
        fetchI18nFile: async () => null,
        fetchI18nTranslations: async () => ({}),
    };
}

const project = {
    projectId: 'demo',
    getMetadata: () => new Map([['title', 'Preview sample']]),
    getNavigation: () => [
        new Map([
            ['id', 'home'],
            ['title', 'First page'],
        ]),
    ],
};

it('registers the same exporter for source downloads and the editor, independently of preview mode', () => {
    expect(browser.SharedExporters).toMatchObject({ generatePreviewFiles, generatePrintPreview });
    expect(browser.ElpxExporter).toBe(api.ElpxExporter);
    const formats = {
        web: api.Html5Exporter,
        page: api.PageExporter,
        scorm: api.Scorm12Exporter,
        'scorm-2004': api.Scorm2004Exporter,
        imscp: api.ImsExporter,
        epub: api.Epub3Exporter,
        ELP: api.ElpxExporter,
        'page-elpx': api.PageElpxExporter,
        block: api.ComponentExporter,
    };
    for (const [name, exporter] of Object.entries(formats)) {
        expect(api.createExporter(name, project, null, null)).toBeInstanceOf(exporter);
    }
    expect(() => api.createExporter('invalid', project, null, null)).toThrow('Unknown export format');
});

it('keeps the downloadable source separate from preview HTML and cleans up the download link', async () => {
    const page = new Window({ url: 'https://editor.invalid/' });
    const saved = globals.document;
    try {
        globals.document = page.document;
        const names: string[] = [];
        page.document.body.addEventListener('click', event => {
            event.preventDefault();
            names.push((event.target as InstanceType<typeof page.HTMLAnchorElement>).download);
        });
        await expect(api.exportAndDownload('elpx', project, null, null, 'empty')).rejects.toThrow('base.css');
        expect(names).toHaveLength(0);
        const assets = { getProjectAssets: async () => [] };
        for (const filename of ['sample', 'sample.elpx']) {
            const source = await api.exportAndDownload('elpx', project, null, editorResources(), filename, {}, assets);
            const files = unzipSync(new Uint8Array(source.data!));
            expect(new TextDecoder().decode(files['content.xml'])).toContain('First page');
        }
        expect(names).toEqual(['sample.elpx', 'sample.elpx']);
        expect(page.document.body.childElementCount).toBe(0);
        const html = await api.quickExport('html5', project, null, editorResources());
        expect(html.success).toBe(true);
    } finally {
        if (saved === undefined) delete globals.document;
        else globals.document = saved;
        await page.happyDOM.close();
    }
});

it('resolves preview math from the editor bundle and shares its renderer with printable activities', async () => {
    const savedWindow = globals.window;
    const savedDocument = globals.document;
    const loaded: string[] = [];
    const rendered: string[] = [];
    const render = async (html: string) => {
        rendered.push(html);
        return { html, count: 0, hasLatex: false, latexRendered: false };
    };
    const win: Record<string, unknown> = { MermaidPreRenderer: { preRender: render } };
    const script = { getAttribute: () => '/school/app/yjs/exporters.bundle.js?v=local' };
    const document = {
        querySelectorAll: () => [script],
        querySelector: () => null,
        createElement: () => ({}),
        head: {
            appendChild(tag: { src: string; onload(): void; onerror(): void }) {
                loaded.push(tag.src);
                if (loaded.length === 1) return tag.onerror();
                if (tag.src.endsWith('LatexPreRenderer.js')) {
                    win.LatexPreRenderer = { preRender: render, preRenderDataGameLatex: render };
                } else {
                    win.MathJax = { tex2svg() {} };
                }
                tag.onload();
            },
        },
    };

    try {
        Object.assign(globals, { window: win, document });
        const assets = { getProjectAssets: async () => [] };
        const fallback = await generatePreviewFiles(project, null, null, assets);
        expect(fallback.success).toBe(true);
        expect(loaded).toEqual(['/school/app/common/LatexPreRenderer.js']);
        const preview = await generatePreviewFiles(project, null, null, assets);
        expect(preview.files?.['index.html']).toBeInstanceOf(ArrayBuffer);
        expect(preview.pagePaths?.get('home')).toBe('index.html');
        expect(loaded.slice(1)).toEqual([
            '/school/app/common/LatexPreRenderer.js',
            '/school/app/common/exe_math/tex-mml-svg.js',
        ]);
        expect(rendered.some(html => html.includes('First page'))).toBe(true);
        expect(api.listProjectInteractiveActivities(project)).toEqual([]);
        expect(api.projectHasTeacherOnlyContent(project)).toBe(false);
        const print = await generatePrintPreview(project, null, {}, assets);
        expect(print.success).toBe(true);
        const worksheet = await api.generateWorksheet(project, {}, assets);
        expect(worksheet.success).toBe(true);
        worksheet.dispose?.();
        expect(loaded).toHaveLength(3);
    } finally {
        if (savedWindow === undefined) delete globals.window;
        else globals.window = savedWindow;
        if (savedDocument === undefined) delete globals.document;
        else globals.document = savedDocument;
    }
});

it('reports a project that closed during preview generation without returning partial files', async () => {
    const closed = {
        ...project,
        getNavigation: () => {
            throw new Error('Project closed');
        },
    };
    const result = await generatePreviewFiles(closed, null, null);
    expect(result.success).toBe(false);
    expect(result.error).toContain('Project closed');
    expect(result.files).toBeUndefined();
});

it('reuses the original image and video handles for previews and still exports documents as bytes', async () => {
    const video = new Blob(['video'], { type: 'video/mp4' });
    const image = new Blob(['photo'], { type: 'image/jpeg' });
    const text = new Blob(['notes'], { type: 'text/plain' });
    const doc = { projectId: 'demo', getMetadata: () => new Map(), getNavigation: () => [] };
    const assets = {
        getProjectAssets: async () => [],
        getAllAssetsMetadata: () => [
            { id: 'clip', filename: 'clip.mp4', mime: video.type },
            { id: 'photo', filename: 'photo.jpg', mime: image.type },
            { id: 'notes', filename: 'notes.txt', mime: text.type },
        ],
        getBlobForExport: async (id: string) => (id === 'clip' ? video : id === 'photo' ? image : text),
    };

    for (const [nativeMedia, nativeImages] of [
        [true, true],
        [true, false],
        [false, false],
        [false, true],
    ]) {
        const result = await generatePreviewFiles(doc, null, null, assets, { nativeMedia, nativeImages });
        expect(result.success).toBe(true);
        const files = Object.entries(result.files ?? {});
        const clip = files.find(([name]) => name.endsWith('clip.mp4'))?.[1];
        const photo = files.find(([name]) => name.endsWith('photo.jpg'))?.[1];
        if (nativeMedia) expect(clip).toBe(video);
        else expect(clip).toBeInstanceOf(ArrayBuffer);
        if (nativeImages) expect(photo).toBe(image);
        else expect(photo).toBeInstanceOf(ArrayBuffer);
        expect(files.find(([name]) => name.endsWith('notes.txt'))?.[1]).toBeInstanceOf(ArrayBuffer);
    }
});

it('keeps custom theme resources in the isolated viewer and out of print and filtered previews', async () => {
    const doc = {
        projectId: 'demo',
        getMetadata: () => new Map([['theme', 'custom']]),
        getNavigation: () => [new Map([['id', 'home']])],
    };
    const themes: string[] = [];
    const resources = editorResources(themes);
    for (const allowCustomTheme of [false, true]) {
        const result = await generatePreviewFiles(doc, null, resources, null, {
            previewContentPolicy: {
                allowCustomTheme,
                prepare: html => ({ html, activeContentFound: false, categories: [], actions: [] }),
            },
        });
        expect(result.success).toBe(true);
        const css = result.files?.['theme/style.css'];
        expect(css).toBeInstanceOf(ArrayBuffer);
        expect(new TextDecoder().decode(css as ArrayBuffer)).toBe(allowCustomTheme ? '/* custom */' : '/* builtin */');
    }

    const print = await generatePrintPreview(doc, resources, { themeUrl: 'https://test.invalid/custom/' });
    expect(print.success).toBe(true);
    expect(print.html).not.toContain('test.invalid');
    expect(themes).toEqual(['builtin/custom', 'custom/custom', 'builtin/base']);
});
