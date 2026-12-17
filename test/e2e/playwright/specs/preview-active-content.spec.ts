import { test, expect } from '../fixtures/auth.fixture';
import { skipInStaticMode } from '../fixtures/auth.fixture';
import {
    getPreviewFrame,
    gotoWorkarea,
    openPreviewPanel,
    selectFirstPage,
    waitForAppReady,
    useLegacyPreviewRuntime,
} from '../helpers/workarea-helpers';

const componentHtml = `
<div id="custom-content">
    <script>window.__customScriptExecuted = true; document.body.setAttribute('data-marker', 'ran');</script>
    <img id="custom-error-image" src="missing-preview-image" onerror="window.__handlerExecuted = true">
    <a id="custom-javascript-link" href="javascript:window.__javascriptUrlExecuted=true">Run</a>
    <svg id="custom-svg" onload="window.__svgHandlerExecuted=true"><script>window.__svgScriptExecuted=true</script></svg>
    <iframe id="custom-srcdoc" srcdoc="<script>parent.__srcdocExecuted=true</script>"></iframe>
    <object id="custom-object" data="data:text/html,<script>parent.__objectExecuted=true</script>"></object>
    <embed id="custom-embed" src="data:image/svg+xml,<svg onload='parent.__embedExecuted=true'/>">
    <form id="custom-form" action="/api/admin"><button type="submit">Submit</button></form>
    <iframe id="custom-youtube" src="https://www.youtube.com/embed/dQw4w9WgXcQ"></iframe>
</div>`;

async function seedActiveContent(page: import('@playwright/test').Page): Promise<void> {
    await page.evaluate(
        ({ html }) => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            const navigation = bridge.documentManager.getNavigation();
            const pageMap = navigation.get(0);
            const pageId = pageMap.get('id');
            const blockId = bridge.structureBinding.createBlock(pageId, 'Policy test');
            bridge.structureBinding.createComponent(pageId, blockId, 'text', {
                htmlContent: html,
                jsonProperties: { nestedHtml: '<img src="missing" onerror="window.__propertyHandler=true">' },
            });
            const metadata = bridge.documentManager.getMetadata();
            metadata.set('extraHeadContent', '<script>window.__customHeaderExecuted=true</script>');
            metadata.set('footer', '<script>window.__customFooterExecuted=true</script><p>Footer marker</p>');
        },
        { html: componentHtml },
    );
}

async function expectProjectPreserved(page: import('@playwright/test').Page): Promise<void> {
    const integrity = await page.evaluate(
        async ({ expectedHtml }) => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            const navigation = bridge.documentManager.getNavigation();
            const component = navigation.get(0).get('blocks').get(0).get('components').get(0);
            const storedHtml = String(component.get('htmlContent'));
            const exported = await (window as any).SharedExporters.quickExport(
                'html5',
                bridge.documentManager,
                bridge.assetCache || null,
                bridge.resourceFetcher || null,
                {},
                bridge.assetManager || null,
            );
            const files = (window as any).fflate.unzipSync(new Uint8Array(exported.data));
            const indexHtml = new TextDecoder().decode(files['index.html']);
            return {
                storedUnchanged: storedHtml === expectedHtml,
                exportHasComponentScript: indexHtml.includes('window.__customScriptExecuted = true'),
                exportHasHeaderScript: indexHtml.includes('window.__customHeaderExecuted=true'),
                exportHasFooterScript: indexHtml.includes('window.__customFooterExecuted=true'),
            };
        },
        { expectedHtml: componentHtml },
    );
    expect(integrity).toEqual({
        storedUnchanged: true,
        exportHasComponentScript: true,
        exportHasHeaderScript: true,
        exportHasFooterScript: true,
    });
}

test('browser preview isolates author content from the first paint without uploading a snapshot', async ({
    authenticatedPage: page,
    createProject,
}) => {
    await gotoWorkarea(page, await createProject(page, 'Browser preview'));
    await waitForAppReady(page);
    await selectFirstPage(page);
    await seedActiveContent(page);

    const uploads: string[] = [];
    page.on('request', request => {
        if (request.method() === 'POST' && request.url().includes('preview-snapshot')) uploads.push(request.url());
    });
    await page.locator('#head-bottom-preview').click();
    const frame = getPreviewFrame(page);
    await expect(frame.locator('body')).toHaveAttribute('data-marker', 'ran');
    const iframe = page.locator('#preview-iframe');
    await expect(iframe).toHaveAttribute('src', /^data:text\/html/);
    await expect(iframe).toHaveAttribute('sandbox', /allow-scripts/);
    await expect(iframe).not.toHaveAttribute('sandbox', /allow-same-origin/);
    expect(await iframe.getAttribute('srcdoc')).toBeNull();
    expect(await iframe.evaluate(element => (element as HTMLIFrameElement).contentDocument === null)).toBe(true);
    expect(await frame.locator('body').evaluate(() => [window.origin, document.referrer])).toEqual(['null', '']);
    await expect(page.locator('#preview-active-content-button')).toHaveAccessibleName(/about author scripts/i);
    await expect(page.locator('#modalConfirm')).toBeHidden();
    await expectProjectPreserved(page);
    expect(uploads).toEqual([]);
});

test.describe('Legacy host without a runtime mode — default filtered state', () => {
    test('blocks author active content by default and never mutates project/export data', async ({
        authenticatedPage,
        createProject,
    }) => {
        const page = authenticatedPage;
        const projectUuid = await createProject(page, 'Preview active content policy');
        await gotoWorkarea(page, projectUuid);
        await waitForAppReady(page);
        await selectFirstPage(page);
        await useLegacyPreviewRuntime(page);
        await seedActiveContent(page);

        await page.locator('#head-bottom-preview').click();
        await expect(page.locator('#previewsidenav')).toHaveClass(/active/);
        await openPreviewPanel(page);
        const frame = getPreviewFrame(page);
        await frame.locator('#custom-content').waitFor({ state: 'attached' });

        // Nothing author-supplied executes; MathJax/theme/iDevice runtime still work.
        const executionState = await frame.locator('body').evaluate(() => ({
            script: (window as any).__customScriptExecuted,
            handler: (window as any).__handlerExecuted,
            javascriptUrl: (window as any).__javascriptUrlExecuted,
            svgHandler: (window as any).__svgHandlerExecuted,
            svgScript: (window as any).__svgScriptExecuted,
            header: (window as any).__customHeaderExecuted,
            footer: (window as any).__customFooterExecuted,
        }));
        expect(executionState).toEqual({});
        await expect(frame.locator('#custom-javascript-link')).not.toHaveAttribute('href');
        await expect(frame.locator('#custom-srcdoc')).not.toHaveAttribute('srcdoc');
        await expect(frame.locator('#custom-srcdoc')).toHaveAttribute('sandbox', '');
        await expect(frame.locator('#custom-object')).toHaveCount(0);
        await expect(frame.locator('#custom-embed')).toHaveCount(0);
        await expect(frame.locator('#custom-form')).not.toHaveAttribute('action');
        // Official runtime scripts still load.
        expect(await frame.locator('script[src]').count()).toBeGreaterThan(0);

        const warning = page.locator('#preview-active-content-button');
        await expect(warning).toBeVisible();
        await expect(warning).toHaveAttribute('aria-pressed', 'false');
        await expect(warning).toHaveAccessibleName(/disabled in the editor preview/i);

        await expectProjectPreserved(page);
    });

    test('the enable dialog defaults to the safe action (social-engineering resistance)', async ({
        authenticatedPage,
        createProject,
    }) => {
        const page = authenticatedPage;
        const projectUuid = await createProject(page, 'Preview enable dialog default');
        await gotoWorkarea(page, projectUuid);
        await waitForAppReady(page);
        await selectFirstPage(page);
        await useLegacyPreviewRuntime(page);
        // Content shaped like a social-engineering lure: instructions to click enable.
        await page.evaluate(() => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            const navigation = bridge.documentManager.getNavigation();
            const pageId = navigation.get(0).get('id');
            const blockId = bridge.structureBinding.createBlock(pageId, 'Lure');
            bridge.structureBinding.createComponent(pageId, blockId, 'text', {
                htmlContent:
                    '<p>To view this content, click the shield icon and enable custom JavaScript.</p>' +
                    '<script>window.__lure=true</script>',
            });
        });

        await page.locator('#head-bottom-preview').click();
        await openPreviewPanel(page);
        const frame = getPreviewFrame(page);
        await frame.locator('article, body').first().waitFor({ state: 'attached' });

        // Nothing auto-enables just because the content asked.
        await expect(page.locator('#preview-active-content-button')).toHaveAttribute('aria-pressed', 'false');

        await page.locator('#preview-active-content-button').click();
        const modal = page.locator('#modalConfirm');
        await expect(modal).toBeVisible();
        // The safe action must be the default: the enable button is not the
        // focused element, and dismissing the dialog leaves content disabled.
        const enableIsFocused = await page.evaluate(() => {
            const active = document.activeElement as HTMLElement | null;
            return active?.tagName === 'BUTTON' && /enable/i.test(active.textContent || '');
        });
        expect(enableIsFocused).toBe(false);
        await modal.getByRole('button', { name: 'Cancel' }).click();
        await expect(page.locator('#preview-active-content-button')).toHaveAttribute('aria-pressed', 'false');
    });
});

test.describe('Legacy host without a runtime mode — opaque capability URLs', () => {
    test.beforeEach(async ({}, testInfo) => {
        skipInStaticMode(test, testInfo, 'Opaque snapshot needs the server capability routes');
    });

    test('enabling switches to an opaque capability-URL iframe the parent cannot reach', async ({
        authenticatedPage,
        createProject,
    }) => {
        const page = authenticatedPage;
        const projectUuid = await createProject(page, 'Preview opaque enable');
        await gotoWorkarea(page, projectUuid);
        await waitForAppReady(page);
        await selectFirstPage(page);
        await useLegacyPreviewRuntime(page);
        await seedActiveContent(page);

        await page.locator('#head-bottom-preview').click();
        await openPreviewPanel(page);

        // Capture capability-URL responses. The server reads no cookie there and
        // never sets one — that authless/cookieless serving is what the code
        // guarantees and is asserted here (and in depth by the integration suite).
        const snapshotResponses: Array<{ status: number; setCookie: string | undefined }> = [];
        page.on('response', response => {
            if (response.url().includes('/preview-snapshot/')) {
                snapshotResponses.push({ status: response.status(), setCookie: response.headers()['set-cookie'] });
            }
        });

        const warning = page.locator('#preview-active-content-button');
        await expect(warning).toBeVisible();
        await warning.click();
        const modal = page.locator('#modalConfirm');
        await expect(modal).toContainText('isolated context');
        await modal.getByRole('button', { name: 'Allow external scripts' }).click();
        await expect(warning).toHaveAttribute('aria-pressed', 'true');

        // The active preview iframe is now opaque: sandbox without allow-same-origin, capability URL src.
        const iframe = page.locator('#preview-iframe');
        await expect.poll(async () => (await iframe.getAttribute('src')) ?? '').toContain('/preview-snapshot/');
        const sandbox = await iframe.getAttribute('sandbox');
        expect(sandbox).toBeTruthy();
        expect(sandbox).not.toContain('allow-same-origin');

        const frame = getPreviewFrame(page);
        // The author marker DOES run inside the isolated frame.
        await expect.poll(() => frame.locator('body').getAttribute('data-marker')).toBe('ran');

        // A probe cannot reach the editor: parent access throws in the opaque origin.
        const parentReachable = await frame.locator('body').evaluate(() => {
            try {
                // Accessing the parent's document from an opaque origin throws.
                void (window.parent as any).document.cookie;
                return true;
            } catch {
                return false;
            }
        });
        expect(parentReachable).toBe(false);
        // Nor does it learn the editor's address, which a host may have put a secret in.
        expect(await frame.locator('body').evaluate(() => document.referrer)).toBe('');

        // The capability route served successfully and never issued a cookie.
        expect(snapshotResponses.length).toBeGreaterThan(0);
        expect(snapshotResponses.some(r => r.status === 200)).toBe(true);
        expect(snapshotResponses.every(r => !r.setCookie)).toBe(true);

        // The YouTube embed is offered as a box with a button: an opaque origin fails the
        // provider's embedder check (Error 153), so the external-media child takes the raw
        // iframe's place. The button is covered by preview-opaque-external-media.spec.ts.
        const facade = frame.locator('[data-exe-embed-facade]');
        await expect(facade).toHaveCount(1);
        await expect(facade).toContainText('www.youtube.com');
        await expect(frame.locator('#custom-youtube')).toHaveCount(0);

        await page.locator('#previewsidenavclose').click();
        await expect(iframe).toHaveAttribute('src', 'about:blank');
    });

    test('disabling returns to the filtered SW preview and revokes the capability URL', async ({
        authenticatedPage,
        createProject,
    }) => {
        const page = authenticatedPage;
        const projectUuid = await createProject(page, 'Preview opaque disable');
        await gotoWorkarea(page, projectUuid);
        await waitForAppReady(page);
        await selectFirstPage(page);
        await useLegacyPreviewRuntime(page);
        await seedActiveContent(page);

        await page.locator('#head-bottom-preview').click();
        await openPreviewPanel(page);
        const warning = page.locator('#preview-active-content-button');
        await warning.click();
        await page.locator('#modalConfirm').getByRole('button', { name: 'Allow external scripts' }).click();
        const iframe = page.locator('#preview-iframe');
        await expect.poll(async () => (await iframe.getAttribute('src')) ?? '').toContain('/preview-snapshot/');
        const capabilityUrl = await iframe.getAttribute('src');

        await warning.click();
        await page.locator('#modalConfirm').getByRole('button', { name: 'Block external scripts' }).click();
        await expect(warning).toHaveAttribute('aria-pressed', 'false');

        // Back to the same-origin SW preview — the template's own sandbox (with
        // allow-same-origin) is restored in place of the opaque one.
        await expect.poll(async () => (await iframe.getAttribute('sandbox')) ?? '').toContain('allow-same-origin');
        // The filtered SW preview reloads asynchronously; wait for it to replace
        // the opaque doc, then the author marker must be absent (script stripped).
        const frame = getPreviewFrame(page);
        await expect.poll(() => frame.locator('body').getAttribute('data-marker')).toBeNull();

        // The disposed capability URL now 404s.
        const status = await page.evaluate(async url => {
            const response = await fetch(url as string, { credentials: 'same-origin' });
            return response.status;
        }, capabilityUrl);
        expect(status).toBe(404);
    });

    test("the grant survives the author's own edits; an import or a collaborator revokes it", async ({
        authenticatedPage,
        createProject,
    }) => {
        const page = authenticatedPage;
        const projectUuid = await createProject(page, 'Preview revocation');
        await gotoWorkarea(page, projectUuid);
        await waitForAppReady(page);
        await selectFirstPage(page);
        await useLegacyPreviewRuntime(page);
        await seedActiveContent(page);

        await page.locator('#head-bottom-preview').click();
        await openPreviewPanel(page);
        const warning = page.locator('#preview-active-content-button');
        await warning.click();
        await page.locator('#modalConfirm').getByRole('button', { name: 'Allow external scripts' }).click();
        await expect(warning).toHaveAttribute('aria-pressed', 'true');

        // A local (untagged) edit KEEPS the grant.
        await page.evaluate(() => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            bridge.documentManager.getMetadata().set('subtitle', 'local edit');
        });
        await expect(warning).toHaveAttribute('aria-pressed', 'true');

        // So does an edit made the way the interface makes it: the structure binding tags
        // its transactions with the document's client id, for the undo manager.
        await page.evaluate(() => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            const pageId = bridge.documentManager.getNavigation().get(0).get('id');
            const blockId =
                bridge.structureBinding.getBlocks(pageId)?.[0]?.id ??
                bridge.structureBinding.createBlock(pageId, 'Content');
            bridge.structureBinding.createComponent(pageId, blockId, 'text', {
                htmlContent: '<p id="added-in-the-editor">added in the editor</p>',
            });
        });
        await expect(warning).toHaveAttribute('aria-pressed', 'true');
        await expect(getPreviewFrame(page).locator('#added-in-the-editor')).toBeVisible();
        expect(await page.locator('#preview-iframe').getAttribute('src')).toContain('/preview-snapshot/');

        // Content from a file revokes it, although an import carries that same tag: it
        // says what it is in the transaction.
        await page.evaluate(() => {
            const ydoc = (window as any).eXeLearning.app.project._yjsBridge.documentManager.ydoc;
            ydoc.transact((transaction: { meta: Map<string, unknown> }) => {
                transaction.meta.set('exe-import', true);
                ydoc.getMap('metadata').set('subtitle', 'imported');
            }, ydoc.clientID);
        });
        await expect(warning).toHaveAttribute('aria-pressed', 'false');
        await warning.click();
        await page.locator('#modalConfirm').getByRole('button', { name: 'Allow external scripts' }).click();
        await expect(warning).toHaveAttribute('aria-pressed', 'true');

        // A simulated REMOTE-origin update (a collaborator's applyUpdate) revokes it.
        await page.evaluate(() => {
            const Y = (window as any).Y;
            const ydoc = (window as any).eXeLearning.app.project._yjsBridge.documentManager.ydoc;
            const scratch = new Y.Doc();
            scratch.getMap('metadata').set('injected', 'remote');
            const update = Y.encodeStateAsUpdate(scratch);
            // A non-local, non-system origin object stands in for the ws provider.
            Y.applyUpdate(ydoc, update, { remoteProviderStub: true });
        });
        await expect(warning).toHaveAttribute('aria-pressed', 'false');
    });

    test('extractToNewTab opens the capability URL while enabled', async ({ authenticatedPage, createProject }) => {
        const page = authenticatedPage;
        const projectUuid = await createProject(page, 'Preview extract opaque');
        await gotoWorkarea(page, projectUuid);
        await waitForAppReady(page);
        await selectFirstPage(page);
        await useLegacyPreviewRuntime(page);
        await seedActiveContent(page);

        await page.locator('#head-bottom-preview').click();
        await openPreviewPanel(page);
        await page.locator('#preview-active-content-button').click();
        await page.locator('#modalConfirm').getByRole('button', { name: 'Allow external scripts' }).click();
        const iframe = page.locator('#preview-iframe');
        await expect.poll(async () => (await iframe.getAttribute('src')) ?? '').toContain('/preview-snapshot/');

        const popupPromise = page.waitForEvent('popup');
        await page.locator('#preview-extract-button').click();
        const popup = await popupPromise;
        expect(popup.url()).toContain('/preview-snapshot/');
        // The tab is the author's content too: it is not told where the editor lives.
        await popup.waitForLoadState('domcontentloaded');
        expect(await popup.evaluate(() => document.referrer)).toBe('');
    });
});
