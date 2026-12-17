import { expect, it } from 'bun:test';
import { generatePreviewForSW, generatePrintPreview } from './index';

it('keeps the original video handle only for browser previews and exports ordinary files as bytes', async () => {
    const video = new Blob(['video'], { type: 'video/mp4' });
    const image = new Blob(['photo'], { type: 'image/jpeg' });
    const doc = { projectId: 'demo', getMetadata: () => new Map(), getNavigation: () => [] };
    const assets = {
        getProjectAssets: async () => [],
        getAllAssetsMetadata: () => [
            { id: 'clip', filename: 'clip.mp4', mime: video.type },
            { id: 'photo', filename: 'photo.jpg', mime: image.type },
        ],
        getBlobForExport: async (id: string) => (id === 'clip' ? video : image),
    };

    for (const nativeMedia of [true, false]) {
        const result = await generatePreviewForSW(doc, null, null, assets, { nativeMedia });
        expect(result.success).toBe(true);
        const files = Object.entries(result.files ?? {});
        const clip = files.find(([name]) => name.endsWith('clip.mp4'))?.[1];
        const photo = files.find(([name]) => name.endsWith('photo.jpg'))?.[1];
        if (nativeMedia) expect(clip).toBe(video);
        else expect(clip).toBeInstanceOf(ArrayBuffer);
        expect(photo).toBeInstanceOf(ArrayBuffer);
    }
});

it('keeps custom theme resources in the isolated viewer and out of print and filtered previews', async () => {
    const doc = {
        projectId: 'demo',
        getMetadata: () => new Map([['theme', 'custom']]),
        getNavigation: () => [new Map([['id', 'home']])],
    };
    const empty = async () => new Map<string, Blob>();
    const themes: string[] = [];
    const resources = {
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
        fetchContentCss: empty,
        fetchGlobalFontFiles: empty,
        fetchExeLogo: async () => null,
        fetchI18nFile: async () => null,
        fetchI18nTranslations: async () => ({}),
    };

    for (const allowCustomTheme of [false, true]) {
        const result = await generatePreviewForSW(doc, null, resources, null, {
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
