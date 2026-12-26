import { test, expect } from '../fixtures/auth.fixture';
import { installProvider, scriptedPlayerFrame } from '../helpers/scripted-video-provider';
import {
    getPreviewFrame,
    gotoWorkarea,
    openPreviewPanel,
    selectFirstPage,
    waitForAppReady,
} from '../helpers/workarea-helpers';

/**
 * Verify the static/PWA build with disposable storage markers. The frame must
 * isolate every page, even offline, and navigation must preserve that boundary.
 */
const SENTINEL = 'capability-sentinel-' + 'x'.repeat(8);

/**
 * Author content: a probe that reports what it can reach, an inline handler, and a provider
 * embed. `<\/script>` keeps the HTML parser from closing the component's own script early.
 */
const PROBE_COMPONENT_HTML = `
<div id="custom-content">
<audio id="local-sound" src="asset://9e3237a3-e3eb-47cf-a986-9e076c730471" preload="metadata"></audio>
<script>
(async () => {
    const r = {};
    const attempt = (k, fn) => { try { r[k] = String(fn()); } catch (e) { r[k] = 'THROWS:' + e.name; } };
    attempt('origin', () => window.origin);
    attempt('parentDocument', () => (parent.document ? 'ACCESSIBLE' : 'no'));
    attempt('topCookie', () => top.document.cookie);
    attempt('cookie', () => document.cookie);
    attempt('referrer', () => document.referrer);
    attempt('localStorage', () => localStorage.getItem('exe-sentinel') ?? 'null');
    attempt('swController', () => (navigator.serviceWorker && navigator.serviceWorker.controller ? 'CONTROLLED' : 'null'));
    r.indexedDB = await new Promise(done => {
        try {
            const req = indexedDB.open('exe-sentinel');
            req.onsuccess = () => {
                try {
                    const get = req.result.transaction('kv').objectStore('kv').get('secret');
                    get.onsuccess = () => done('READ:' + get.result);
                    get.onerror = () => done('ERROR');
                } catch (e) { done('THROWS:' + e.name); }
            };
            req.onerror = () => done('ERROR:' + (req.error && req.error.name));
        } catch (e) { done('THROWS:' + e.name); }
    });
    try { const res = await fetch('/viewer/index.html'); r.fetchViewer = 'OK:' + res.status; } catch (e) { r.fetchViewer = 'THROWS:' + e.name; }
    document.body.setAttribute('data-marker', 'ran');
    const out = document.createElement('pre');
    out.id = 'probe-result';
    out.textContent = JSON.stringify(r);
    document.body.appendChild(out);
})();
</script>
<img id="custom-error-image" src="missing-preview-image" onerror="document.body.setAttribute('data-handler', 'ran')">
<iframe id="custom-youtube" src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>
</div>`;

async function seedProject(page: import('@playwright/test').Page | import('@playwright/test').Frame): Promise<void> {
    await page.evaluate(
        async ({ html }) => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            // WebKit rounds a 1 ms clip to zero. Use 100 ms of silent 8-bit PCM at 8 kHz.
            const header = atob('UklGRkQDAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSADAAA=');
            const blob = new Blob(
                [Uint8Array.from(header, char => char.charCodeAt(0)), new Uint8Array(800).fill(128)],
                { type: 'audio/wav' },
            );
            await bridge.assetManager.putAsset({
                id: '9e3237a3-e3eb-47cf-a986-9e076c730471',
                filename: 'quiet.wav',
                mime: blob.type,
                size: blob.size,
                blob,
            });
            const navigation = bridge.documentManager.getNavigation();
            const pageId = navigation.get(0).get('id');
            const blockId = bridge.structureBinding.createBlock(pageId, 'Probe');
            bridge.structureBinding.createComponent(pageId, blockId, 'text', { htmlContent: html });
            const second = bridge.structureBinding.addPage('Second page', null);
            const secondId = second.id || second.pageId;
            const secondBlock = bridge.structureBinding.createBlock(secondId, 'Second');
            bridge.structureBinding.createComponent(secondId, secondBlock, 'text', {
                htmlContent: '<p id="page-two-marker">second page content</p>',
            });
        },
        { html: PROBE_COMPONENT_HTML },
    );
}

/** Editor-origin secrets the author script must never be able to observe. */
async function plantSentinels(page: import('@playwright/test').Page): Promise<void> {
    await page.evaluate(async secret => {
        document.cookie = `exe-sentinel=${secret}; path=/`;
        localStorage.setItem('exe-sentinel', secret);
        await new Promise<void>((resolve, reject) => {
            const req = indexedDB.open('exe-sentinel', 1);
            req.onupgradeneeded = () => req.result.createObjectStore('kv');
            req.onsuccess = () => {
                const tx = req.result.transaction('kv', 'readwrite');
                tx.objectStore('kv').put(secret, 'secret');
                tx.oncomplete = () => {
                    req.result.close();
                    resolve();
                };
                tx.onerror = () => reject(tx.error);
            };
            req.onerror = () => reject(req.error);
        });
    }, SENTINEL);
}

test('an embedded static editor opens an isolated preview from its document base (#2770)', async ({ page }) => {
    await page.goto('/app/preview.html');
    const source = await (await page.request.get('/')).text();
    const loaded = page.waitForEvent('framenavigated', frame => frame.url() === 'about:srcdoc');
    await page.evaluate(html => {
        // Only the trusted editor is embedded via srcdoc. The course stays in its own opaque frame.
        const editor = document.createElement('iframe');
        editor.style.cssText = 'width:100%;height:100vh';
        editor.srcdoc = html.replace(
            '<head>',
            `<head><base href="${location.origin}/"><script>window.__EXE_EMBEDDING_CONFIG__ = {parentOrigin: window.origin};</script>`,
        );
        document.body.append(editor);
    }, source);
    const editor = await loaded;
    await editor.waitForFunction(
        () => (window as any).eXeLearning?.app?.project?._yjsBridge?.documentManager?.getNavigation()?.length > 0,
    );
    await editor.waitForFunction(() => typeof (window as any).MathJax?.tex2svgPromise === 'function');
    expect(
        await editor.evaluate(async () => {
            const math = await (window as any).MathJax.tex2svgPromise('x^2');
            return !!math.querySelector('svg');
        }),
    ).toBe(true);
    await seedProject(editor);
    await editor.locator('#head-bottom-preview').click();
    await expect(editor.frameLocator('#preview-iframe').locator('body')).toHaveAttribute('data-marker', 'ran');

    const opened = page.waitForEvent('popup');
    await editor.locator('#preview-extract-button').click();
    const tab = await opened;
    const course = tab.frameLocator('iframe[sandbox]');
    await expect(course.locator('body')).toHaveAttribute('data-marker', 'ran');
    expect(await course.locator('html').evaluate(() => window.origin)).toBe('null');
    expect(await tab.evaluate(() => window.opener === null)).toBe(true);
    await expect.poll(() => tab.evaluate(() => !!(window as any).exeExternalMediaHost)).toBe(true);
    await tab.close();
});

test.describe('Static browser preview isolation', () => {
    test.beforeEach(async ({ authenticatedPage: page, createProject }) => {
        const projectUuid = await createProject(page, 'Static preview isolation');
        await gotoWorkarea(page, projectUuid);
        await waitForAppReady(page);
        await selectFirstPage(page);
        await seedProject(page);
        await plantSentinels(page);
    });

    test('the shield describes the author script without changing the document', async ({
        authenticatedPage: page,
    }) => {
        await page.locator('#head-bottom-preview').click();
        const frame = getPreviewFrame(page);
        await expect(frame.locator('body')).toHaveAttribute('data-marker', 'ran');
        const warning = page.locator('#preview-active-content-button');
        await expect(warning).toHaveAccessibleName(/about author scripts/i);
        await expect(warning).toHaveText('');
        await expect(warning.locator('svg')).toBeVisible();
        await expect(warning).not.toHaveAttribute('aria-pressed');
        const iframe = page.locator('#preview-iframe');
        const initial = await iframe.getAttribute('src');
        await warning.press('Enter');
        const dialog = page.locator('#modalAlert');
        await expect(dialog).toHaveAccessibleName('Author scripts');
        await expect(dialog).toHaveAccessibleDescription(/without direct access to the editor.*other sites/);
        await expect(dialog).toContainText('without direct access to the editor');
        await expect(dialog).toContainText('other sites');
        await expect(page.locator('#modalConfirm')).toBeHidden();
        await dialog.getByRole('button').last().click();
        await expect(dialog).toBeHidden();
        expect(await iframe.getAttribute('src')).toBe(initial);
        expect(await frame.locator('body').evaluate(() => window.origin)).toBe('null');
    });

    test('runs scripts in an opaque document in the editor and an offline tab', async ({ authenticatedPage: page }) => {
        await page.locator('#head-bottom-preview').click();
        await openPreviewPanel(page);
        const iframe = page.locator('#preview-iframe');
        await expect(iframe).toHaveAttribute('src', /^data:text\/html/);
        expect((await iframe.getAttribute('src'))?.length).toBeLessThan(2048);
        const sandbox = (await iframe.getAttribute('sandbox')) ?? '';
        expect(sandbox).toContain('allow-scripts');
        expect(sandbox).not.toContain('allow-same-origin');
        expect(await iframe.getAttribute('srcdoc')).toBeNull();
        // Fullscreen is granted to every origin: the document has none for a bare token to name.
        await expect(iframe).toHaveAttribute('allow', /(^|; )fullscreen \*$/);

        // The author's code RUNS — script and inline handler alike. This is the point: the
        // boundary is the origin, not a filter.
        const frame = getPreviewFrame(page);
        await expect.poll(() => frame.locator('body').getAttribute('data-marker')).toBe('ran');
        await expect.poll(() => frame.locator('body').getAttribute('data-handler')).toBe('ran');

        // …and reaches none of the editor's sentinels or surfaces.
        await frame.locator('#probe-result').waitFor({ state: 'attached' });
        const probe = JSON.parse((await frame.locator('#probe-result').textContent()) ?? '{}');
        expect(probe.origin).toBe('null');
        expect(probe.parentDocument).toMatch(/^THROWS:/);
        expect(probe.topCookie).toMatch(/^THROWS:/);
        expect(probe.cookie).not.toContain(SENTINEL);
        // The editor's address, which a host may have put a secret in, is not told to it.
        expect(probe.referrer).toBe('');
        // The document's storage is its own, in memory (the external-media child gives a
        // sandboxed page one): the editor's value is not in it.
        expect(probe.localStorage).toBe('null');
        expect(probe.indexedDB).not.toContain(SENTINEL);
        expect(probe.indexedDB).toMatch(/^(THROWS|ERROR)/);
        expect(probe.swController).not.toBe('CONTROLLED');
        // The Service-Worker-served viewer is not reachable from the opaque document.
        expect(probe.fetchViewer).not.toBe('OK:200');

        // The provider embed is offered as a box with a button (the opaque origin
        // fails YouTube's embedder check); the raw iframe is gone. The child that does it
        // was inlined with the document: nothing is fetched from inside the frame.
        // The sound of the project has an address minted in the frame, which has no name: the
        // file's own follows it, for the scripts that read the kind of a media file there.
        await expect(frame.locator('#local-sound')).toHaveAttribute('src', /^blob:null\/[^#]+#\/quiet\.wav$/);
        await expect
            .poll(() => frame.locator('#local-sound').evaluate((el: HTMLAudioElement) => el.duration))
            .toBeGreaterThan(0);
        await expect(frame.locator('[data-exe-embed-facade]')).toHaveCount(1);
        await expect(frame.locator('#custom-youtube')).toHaveCount(0);

        // Multi-page navigation is parent-bridged and needs NO network: the inlined document
        // carries everything, which is what makes the transport hold offline.
        await page.context().setOffline(true);
        try {
            await frame.locator('body').evaluate(body => {
                body.addEventListener('click', () => localStorage.setItem('timer', '42'));
            });
            await frame.locator('#siteNav a', { hasText: 'Second page' }).click();
            await expect(frame.locator('#page-two-marker')).toBeVisible();
            expect(await frame.locator('body').evaluate(() => localStorage.getItem('timer'))).toBe('42');
            expect((await iframe.getAttribute('sandbox')) ?? '').not.toContain('allow-same-origin');
            expect(await iframe.getAttribute('srcdoc')).toBeNull();

            await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
            const opened = page.waitForEvent('popup');
            await page.locator('#preview-extract-button').click();
            const offlineTab = await opened;
            const offlineFrame = offlineTab.frameLocator('iframe[sandbox]');
            await expect(offlineFrame.locator('#page-two-marker')).toBeVisible();
            await offlineFrame.locator('body').evaluate(body => {
                body.addEventListener('click', () => localStorage.setItem('timer', '37'));
            });
            await offlineFrame.locator('#siteNav a').first().press('Enter');
            await expect(offlineFrame.locator('body')).toHaveAttribute('data-marker', 'ran');
            expect(await offlineFrame.locator('body').evaluate(() => localStorage.getItem('timer'))).toBe('37');
            expect(await frame.locator('body').evaluate(() => localStorage.getItem('timer'))).toBe('42');
            await expect(frame.locator('#page-two-marker')).toBeVisible();
            expect(await offlineTab.evaluate(() => window.opener === null)).toBe(true);
            expect(await offlineFrame.locator('html').evaluate(() => [window.origin, document.referrer])).toEqual([
                'null',
                '',
            ]);
            await expect
                .poll(() => offlineFrame.locator('#local-sound').evaluate((el: HTMLAudioElement) => el.duration))
                .toBeGreaterThan(0);
            await offlineTab.close();
        } finally {
            await page.context().setOffline(false);
        }

        // Pinned mode uses the same transport on the pinned frame.
        await page.locator('#preview-pin-button').click();
        const shield = page.locator('#preview-pinned-active-content-button');
        await expect(shield).toHaveAccessibleName(/about author scripts/i);
        await expect(shield).toHaveText('');
        await expect(shield.locator('svg')).toBeVisible();
        const pinned = page.locator('#preview-pinned-iframe');
        await expect(pinned).toHaveAttribute('src', /^data:text\/html/);
        await expect(page.frameLocator('#preview-pinned-iframe').locator('#page-two-marker')).toBeVisible();
        expect((await pinned.getAttribute('sandbox')) ?? '').not.toContain('allow-same-origin');
        await expect(pinned).toHaveAttribute('allow', /(^|; )fullscreen \*$/);
        await expect(iframe).not.toHaveAttribute('src', /^data:text\/html/);
        await page.locator('#preview-unpin-button').click();
        await expect(page.locator('#previewsidenav')).toHaveClass(/active/);

        await expect(frame.locator('#page-two-marker')).toBeVisible();
        await frame.locator('#siteNav a').first().click();
        await expect(frame.locator('body')).toHaveAttribute('data-marker', 'ran');

        // The tab itself is trusted. Only its sandbox may contain the author document.
        const popupPromise = page.waitForEvent('popup');
        await page.locator('#preview-extract-button').click();
        const popup = await popupPromise;
        const detached = popup.frameLocator('body > iframe[sandbox]');
        await expect(detached.locator('body')).toHaveAttribute('data-marker', 'ran');
        expect(await popup.evaluate(() => window.opener === null)).toBe(true);
        expect(await popup.evaluate(() => document.referrer)).toBe('');
        expect(await detached.locator('html').evaluate(() => document.referrer)).toBe('');
        await expect(popup.locator('#custom-content')).toHaveCount(0);
        expect(await detached.locator('html').evaluate(() => window.origin)).toBe('null');
        await expect(popup.locator('body > iframe[sandbox]')).toHaveAttribute('allow', /(^|; )fullscreen \*$/);
        expect(await detached.locator('html').evaluate(() => document.fullscreenEnabled)).toBe(true);
        expect(new URL(popup.url()).pathname).toMatch(/\/app\/preview(?:\.html)?$/);
        await expect
            .poll(() => detached.locator('#local-sound').evaluate((el: HTMLAudioElement) => el.duration))
            .toBeGreaterThan(0);
        await installProvider(popup);
        await detached.locator('[data-exe-embed-facade] button').click();
        await scriptedPlayerFrame(popup, '.exe-media-inline iframe');
        await expect(popup.locator('.exe-media-panel__bar')).toHaveCount(0);

        await detached.locator('#siteNav a', { hasText: 'Second page' }).click();
        await expect(detached.locator('#page-two-marker')).toBeVisible();
        await expect(popup.locator('.exe-media-clip')).toHaveCount(0);
        await expect(frame.locator('body')).toHaveAttribute('data-marker', 'ran');

        await page.locator('#previewsidenavclose').click();
        await expect(detached.locator('#page-two-marker')).toBeVisible();
        await popup.close();

        // The stored project was never touched by any of this.
        const stored = await page.evaluate(() => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            const component = bridge.documentManager
                .getNavigation()
                .get(0)
                .get('blocks')
                .get(0)
                .get('components')
                .get(0);
            return String(component.get('htmlContent'));
        });
        expect(stored).toBe(PROBE_COMPONENT_HTML);
    });

    test('a remote update retires the previous snapshot and keeps the new one isolated', async ({
        authenticatedPage: page,
    }) => {
        await page.locator('#head-bottom-preview').click();
        const iframe = page.locator('#preview-iframe');
        const body = getPreviewFrame(page).locator('body');
        await expect(body).toHaveAttribute('data-marker', 'ran');
        const before = await iframe.getAttribute('src');
        const opened = page.waitForEvent('popup');
        await page.locator('#preview-extract-button').click();
        const tab = await opened;
        await expect(tab.frameLocator('iframe[sandbox]').locator('body')).toHaveAttribute('data-marker', 'ran');

        await page.evaluate(() => {
            const Y = (window as any).Y;
            const ydoc = (window as any).eXeLearning.app.project._yjsBridge.documentManager.ydoc;
            const scratch = new Y.Doc();
            scratch.getMap('metadata').set('injected', 'remote');
            Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(scratch), { remoteProviderStub: true });
        });
        await expect.poll(() => tab.isClosed()).toBe(true);
        await expect.poll(() => iframe.getAttribute('src')).not.toBe(before);
        await expect(body).toHaveAttribute('data-marker', 'ran');
        expect(await body.evaluate(() => window.origin)).toBe('null');
        await expect(iframe).not.toHaveAttribute('sandbox', /allow-same-origin/);
    });
});
