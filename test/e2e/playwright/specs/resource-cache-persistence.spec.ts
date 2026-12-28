import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test, expect } from '../fixtures/auth.fixture';
import { getPreviewFrame, gotoWorkarea, openPreviewPanel, waitForAppReady } from '../helpers/workarea-helpers';

test('startup preserves current resource cache entries across reloads', async ({
    authenticatedPage,
    createProject,
}) => {
    const page = authenticatedPage;
    const projectId = await createProject(page, 'Resource cache persistence');
    await gotoWorkarea(page, projectId);

    const versions = await page.evaluate(async () => {
        const exe = (window as any).eXeLearning;
        const { resourceCache: cache, resourceFetcher: fetcher } = exe.app.project._yjsBridge;
        const version = exe.version || 'v0.0.0';
        const hash = fetcher.bundleManifest?.libs?.hash;
        const libs = hash ? `${version}-${hash.substring(0, 8)}` : version;
        const theme = `${version}-1712345678`;
        const files = new Map([['cache-test.js', new Blob(['persisted resource'])]]);
        await cache.set('libs', 'base', libs, files);
        await cache.set('theme', 'cache-test-site', theme, files);
        await cache.set('theme', 'cache-test-plain', version, files);
        await cache.set('libs', 'cache-test-old', 'obsolete-abcdef12', files);
        return { libs, theme, version };
    });

    await page.reload();
    await waitForAppReady(page);

    const cached = await page.evaluate(async ({ libs, theme, version }) => {
        const { resourceCache: cache, resourceFetcher: fetcher } = (window as any).eXeLearning.app.project._yjsBridge;
        const libraries = await cache.get('libs', 'base', libs);
        const siteTheme = await cache.get('theme', 'cache-test-site', theme);
        const plainTheme = await cache.get('theme', 'cache-test-plain', version);
        const fetchedLibraries = await fetcher.fetchBaseLibraries();
        return {
            libraries: await libraries?.get('cache-test.js')?.text(),
            siteTheme: await siteTheme?.get('cache-test.js')?.text(),
            plainTheme: await plainTheme?.get('cache-test.js')?.text(),
            fetchedLibraries: await fetchedLibraries.get('cache-test.js')?.text(),
            old: await cache.has('libs', 'cache-test-old', 'obsolete-abcdef12'),
        };
    }, versions);

    expect(cached).toEqual({
        libraries: 'persisted resource',
        siteTheme: 'persisted resource',
        plainTheme: 'persisted resource',
        fetchedLibraries: 'persisted resource',
        old: false,
    });
});

test('startup keeps only the newest cache entry per resource', async ({ authenticatedPage, createProject }) => {
    const page = authenticatedPage;
    const projectId = await createProject(page, 'Resource cache pruning');
    await gotoWorkarea(page, projectId);

    // Seed several generations of the same resources with explicit timestamps, as
    // repeated site-theme uploads and libs rebuilds would produce over time.
    const version = await page.evaluate(async () => {
        const exe = (window as any).eXeLearning;
        const cache = exe.app.project._yjsBridge.resourceCache;
        const appVersion = exe.version || 'v0.0.0';

        const seed = (type: string, name: string, suffix: string, cachedAt: number) =>
            new Promise((resolve, reject) => {
                const store = cache.db.transaction(['resources'], 'readwrite').objectStore('resources');
                const resourceVersion = `${appVersion}-${suffix}`;
                const request = store.put({
                    key: `${type}:${name}:${resourceVersion}`,
                    type,
                    name,
                    version: resourceVersion,
                    files: [{ path: 'cache-test.js', blob: new Blob([suffix]) }],
                    cachedAt,
                });
                request.onsuccess = () => resolve(null);
                request.onerror = () => reject(request.error);
            });

        await seed('theme', 'prune-test-site', '1712000000', 1000);
        await seed('theme', 'prune-test-site', '1712500000', 2000);
        await seed('theme', 'prune-test-site', '1712999999', 3000);
        await seed('libs', 'prune-test-base', 'aaaaaaaa', 1000);
        await seed('libs', 'prune-test-base', 'bbbbbbbb', 2000);
        await seed('theme', 'prune-test-other', '1712000000', 1000);

        return appVersion;
    });

    await page.reload();
    await waitForAppReady(page);

    const survivors = await page.evaluate(async appVersion => {
        const cache = (window as any).eXeLearning.app.project._yjsBridge.resourceCache;
        const read = async (type: string, name: string, suffix: string) => {
            const files = await cache.get(type, name, `${appVersion}-${suffix}`);
            return (await files?.get('cache-test.js')?.text()) ?? null;
        };
        return {
            themeOldest: await read('theme', 'prune-test-site', '1712000000'),
            themeMiddle: await read('theme', 'prune-test-site', '1712500000'),
            themeNewest: await read('theme', 'prune-test-site', '1712999999'),
            libsOlder: await read('libs', 'prune-test-base', 'aaaaaaaa'),
            libsNewest: await read('libs', 'prune-test-base', 'bbbbbbbb'),
            otherTheme: await read('theme', 'prune-test-other', '1712000000'),
        };
    }, version);

    expect(survivors).toEqual({
        themeOldest: null,
        themeMiddle: null,
        themeNewest: '1712999999',
        libsOlder: null,
        libsNewest: 'bbbbbbbb',
        otherTheme: '1712000000',
    });
});

test('a preview opened during project restore uses the same download', async ({ authenticatedPage, createProject }) => {
    const page = authenticatedPage;
    const projectId = await createProject(page, 'Shared asset download');
    await gotoWorkarea(page, projectId);
    const id = 'a0d4ad4b-08b5-48af-a401-eac2b6f31271';
    let downloads = 0;
    await page.route('**/asset-recovery/**', async route => {
        if (route.request().url().endsWith('/assets')) {
            return route.fulfill({ json: { data: [{ clientId: id }] } });
        }
        downloads++;
        // Keep the response in flight until the preview asks for the missing bytes.
        await page.waitForFunction(() => performance.getEntriesByName('preview-read').length > 0);
        await route.fulfill({
            contentType: 'image/png',
            body: Buffer.from(
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
                'base64',
            ),
        });
    });

    const started = page.waitForRequest(
        request => request.url().includes('/asset-recovery/') && request.url().endsWith(id),
    );
    await page.evaluate(id => {
        const { assetManager, documentManager, structureBinding } = (window as any).eXeLearning.app.project._yjsBridge;
        assetManager.setServerConfig('/asset-recovery', 'test');
        assetManager.setAssetMetadata(id, { filename: 'pixel.png', mime: 'image/png', uploaded: true });
        const pageId = documentManager.getNavigation().get(0).get('id');
        const blockId = structureBinding.createBlock(pageId, 'Photo');
        structureBinding.createComponent(pageId, blockId, 'text', {
            htmlContent: `<img id="restored" src="asset://${id}" alt="Restored">`,
        });
        const read = assetManager._fetchBlobFromServer.bind(assetManager);
        assetManager._fetchBlobFromServer = (key: string) => {
            if (key === id) performance.mark('preview-read');
            return read(key);
        };
        void assetManager.downloadMissingAssets('/asset-recovery', 'test');
    }, id);
    await started;
    await openPreviewPanel(page);
    await expect(getPreviewFrame(page).locator('#restored')).toHaveJSProperty('naturalWidth', 1);
    expect(downloads).toBe(1);
});

test('preview keeps a restored image when the cache acknowledges a missing entry', async ({
    authenticatedPage: page,
    createProject,
}) => {
    await gotoWorkarea(page, await createProject(page, 'Unavailable asset storage'));
    const id = '671197a4-3587-4e38-a980-e3cda69c9e64';
    await page.evaluate(async id => {
        const { assetManager, documentManager, structureBinding } = (window as any).eXeLearning.app.project._yjsBridge;
        // Reproduce a private WebKit reload while keeping the real IndexedDB fallback.
        const cache = await caches.open(assetManager.getCacheName());
        cache.put = async () => undefined;
        assetManager._getCacheStorage = () => ({ open: async () => cache });
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="37" height="9"><rect width="37" height="9"/></svg>';
        assetManager.setAssetMetadata(id, { filename: 'shape.svg', mime: 'image/svg+xml', uploaded: true });
        await assetManager.putBlob(id, new Blob([svg], { type: 'image/svg+xml' }));
        const pageId = documentManager.getNavigation().get(0).get('id');
        structureBinding.createComponent(pageId, structureBinding.createBlock(pageId, 'Shape'), 'text', {
            htmlContent: `<img id="shape" src="asset://${id}" alt="Shape">`,
        });
    }, id);
    await page.waitForFunction(
        id => !(window as any).eXeLearning.app.project._yjsBridge.assetManager.blobCache.has(id),
        id,
    );
    await openPreviewPanel(page);
    await expect(getPreviewFrame(page).locator('#shape')).toHaveJSProperty('naturalWidth', 37);
});

test('the pending file stays readable until import finishes', async ({ authenticatedPage: page, createProject }) => {
    await gotoWorkarea(page, await createProject(page, 'Pending import'));
    const result = await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('exelearning-pending-import', 1);
            request.onupgradeneeded = () => request.result.createObjectStore('files');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const project = (window as any).eXeLearning.app.project;
        const original = project.importFromElpxViaYjs;
        const store = () => db.transaction('files', 'readwrite').objectStore('files');
        const key = 'pending-import';
        const exists = () =>
            new Promise<boolean>((resolve, reject) => {
                const request = store().getKey(key);
                request.onsuccess = () => resolve(request.result === key);
                request.onerror = () => reject(request.error);
            });
        try {
            // Use the same key as a project waiting for import across an editor upgrade.
            store().put({ name: 'movie.elpx', bytes: new TextEncoder().encode('video').buffer }, key);
            let during = false;
            let content = '';
            project.importFromElpxViaYjs = async (file: File) => {
                during = await exists();
                content = await file.text();
            };
            await project._processPendingImport(new URLSearchParams('pendingImport=1'));
            return { during, content, after: await exists() };
        } finally {
            project.importFromElpxViaYjs = original;
            db.close();
        }
    });
    expect(result).toEqual({ during: true, content: 'video', after: false });
});

test('preview can seek in imported audio before it reaches persistent storage', async ({
    authenticatedPage: page,
    createProject,
}) => {
    await gotoWorkarea(page, await createProject(page, 'Seek in imported audio'));
    const header = readFileSync(path.resolve(__dirname, '../../../fixtures/sample-audio.wav')).subarray(0, 44);
    await page.evaluate(
        async header => {
            const { assetManager, documentManager, structureBinding } = (window as any).eXeLearning.app.project
                ._yjsBridge;
            // Extend the PCM fixture with silence so a seek requires reading past the initial buffer.
            const bytes = new Uint8Array(44 + 720 * 96000);
            bytes.set(header);
            const wav = new DataView(bytes.buffer);
            wav.setUint32(4, bytes.length - 8, true);
            wav.setUint32(24, 48000, true);
            wav.setUint32(28, 96000, true);
            wav.setUint32(40, bytes.length - 44, true);
            const file = 'resources/track.wav';
            const put = assetManager._putToCache;
            assetManager._putToCache = async () => {
                throw new Error('Storage unavailable');
            };
            const ids = await assetManager.extractAssetsFromZip({ [file]: bytes }).finally(() => {
                assetManager._putToCache = put;
            });
            const pageId = documentManager.getNavigation().get(0).get('id');
            const blockId = structureBinding.createBlock(pageId, 'Audio');
            structureBinding.createComponent(pageId, blockId, 'text', {
                htmlContent: `<audio controls muted src="asset://${ids.get(file)}"></audio>`,
            });
        },
        [...header],
    );
    await openPreviewPanel(page);
    const audio = getPreviewFrame(page).locator('audio').first();
    await expect(audio).toHaveJSProperty('duration', 720);
    await audio.evaluate((el: HTMLAudioElement) => {
        el.muted = true;
        el.currentTime = 684;
        return el.play();
    });
    await expect.poll(() => audio.evaluate((el: HTMLAudioElement) => el.currentTime)).toBeGreaterThan(684.1);
});
