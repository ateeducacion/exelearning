import { test, expect } from '../fixtures/auth.fixture';
import {
    getPreviewFrame,
    gotoWorkarea,
    openPreviewPanel,
    selectFirstPage,
    waitForAppReady,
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
        if (
            /preview-snapshot|preview-session|preview-sw\.js/.test(request.url()) ||
            (request.method() === 'POST' && /application\/zip/.test(request.headers()['content-type'] ?? ''))
        ) {
            uploads.push(request.url());
        }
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
    // The course may go fullscreen, as a game or a video of its own does. The grant names every
    // origin: the document has none, and a bare `fullscreen` names the origin of an address.
    await expect(iframe).toHaveAttribute('allow', /(^|; )fullscreen \*$/);
    expect(await frame.locator('body').evaluate(() => document.fullscreenEnabled)).toBe(true);
    const shield = page.locator('#preview-active-content-button');
    await expect(shield).toHaveAccessibleName(/about author scripts/i);
    await expect(shield).toHaveText('');
    await expect(shield.locator('svg')).toBeVisible();
    await shield.press('Enter');
    const notice = page.locator('#modalAlert');
    await expect(notice.getByRole('button').last()).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(notice).toBeHidden();
    await expect(shield).toBeFocused();
    await expect(iframe).toHaveAttribute('src', /^data:text\/html/);
    await expect(page.locator('#modalConfirm')).toBeHidden();
    await expect
        .poll(() =>
            frame.locator('body').evaluate(() => {
                const scope = window as any;
                return [scope.__customHeaderExecuted, scope.__customFooterExecuted, scope.__handlerExecuted];
            }),
        )
        .toEqual([true, true, true]);
    expect(await page.evaluate(() => (window as any).__customScriptExecuted)).toBeUndefined();
    await expectProjectPreserved(page);
    const opened = page.waitForEvent('popup');
    await page.locator('#preview-extract-button').click();
    const tab = await opened;
    const detached = tab.frameLocator('iframe[sandbox]');
    await expect(detached.locator('body')).toHaveAttribute('data-marker', 'ran');
    await expect(tab.locator('iframe[sandbox]')).toHaveAttribute('allow', /(^|; )fullscreen \*$/);
    expect(await tab.evaluate(() => window.opener)).toBeNull();
    expect(await detached.locator('body').evaluate(() => window.origin)).toBe('null');

    await page.evaluate(async () => {
        const app = (window as any).eXeLearning.app;
        const component = app.project._yjsBridge.documentManager
            .getNavigation()
            .get(0)
            .get('blocks')
            .get(0)
            .get('components')
            .get(0);
        component.set('htmlContent', '<p id="unsaved">Updated without saving</p>');
        await app.interface.previewButton.getPanel().refresh();
    });
    await expect(frame.locator('#unsaved')).toHaveText('Updated without saving');
    await expect(detached.locator('#custom-content')).toBeAttached();
    await page.locator('#previewsidenavclose').click();
    await expect(detached.locator('body')).toHaveAttribute('data-marker', 'ran');
    await tab.close();
    expect(uploads).toEqual([]);
});

test('a failed export clears the previous document and can retry locally', async ({
    authenticatedPage: page,
    createProject,
}) => {
    await gotoWorkarea(page, await createProject(page, 'Preview retry'));
    await waitForAppReady(page);
    await selectFirstPage(page);
    await seedActiveContent(page);
    await openPreviewPanel(page);
    const frame = getPreviewFrame(page);
    await expect(frame.locator('body')).toHaveAttribute('data-marker', 'ran');
    await page.evaluate(async () => {
        const panel = (window as any).eXeLearning.app.interface.previewButton.getPanel();
        const generate = panel._generatePreviewFiles;
        try {
            panel._generatePreviewFiles = async () => ({ success: false, error: 'Preview unavailable' });
            await panel.refresh();
        } finally {
            panel._generatePreviewFiles = generate;
        }
    });
    await expect(frame.locator('.error')).toContainText('Preview unavailable');
    await expect(frame.locator('#custom-content')).toHaveCount(0);
    expect(await frame.locator('body').evaluate(() => window.origin)).toBe('null');
    await page.evaluate(() => (window as any).eXeLearning.app.interface.previewButton.getPanel().refresh());
    await expect(frame.locator('body')).toHaveAttribute('data-marker', 'ran');
});

test('keeps a nested page and its anchor across edits while detached readers navigate independently', async ({
    authenticatedPage: page,
    createProject,
}) => {
    await gotoWorkarea(page, await createProject(page, 'Preview navigation'));
    await waitForAppReady(page);
    await selectFirstPage(page);
    const lesson = await page.evaluate(() => {
        const bridge = (window as any).eXeLearning.app.project._yjsBridge;
        const binding = bridge.structureBinding;
        const home = bridge.documentManager.getNavigation().get(0).get('id');
        const section = binding.addPage('Section', home).id;
        const lesson = binding.addPage('Lesson', section).id;
        const text = (id: string, htmlContent: string) =>
            binding.createComponent(id, binding.createBlock(id, 'Text'), 'text', { htmlContent });
        text(home, '<a id="lesson-link" href="html/lesson.html?nav=true#intro">Lesson</a>');
        text(lesson, '<a id="intro" href="#answer">Answer</a><p id="answer">Forty-two</p>');
        return lesson;
    });

    await page.locator('#head-bottom-preview').click();
    const frame = getPreviewFrame(page);
    await frame.locator('#lesson-link').click();
    await frame.locator('#intro').click();
    await expect.poll(() => frame.locator('#answer').evaluate(() => location.hash)).toBe('#answer');

    const detach = async () => {
        const popup = page.waitForEvent('popup');
        await page.locator('#preview-extract-button').click();
        const tab = await popup;
        const reader = tab.frameLocator('body > iframe[sandbox]');
        await expect(reader.locator('#answer')).toBeVisible();
        expect(
            await reader
                .locator('#answer')
                .evaluate(() => [window.origin, location.hash, new URLSearchParams(location.search).get('nav')]),
        ).toEqual(['null', '#answer', 'true']);
        return { tab, reader };
    };
    const first = await detach();
    await first.reader.locator('#siteNav a').first().click();
    await expect(first.reader.locator('#lesson-link')).toBeVisible();
    const second = await detach();

    await page.evaluate(id => {
        const project = (window as any).eXeLearning.app.project;
        const binding = project._yjsBridge.structureBinding;
        project.renamePageViaYjs(id, 'Renamed');
        binding.createComponent(id, binding.createBlock(id, 'Edit'), 'text', {
            htmlContent: '<p id="edit">Unsaved</p>',
        });
    }, lesson);
    await expect(frame.locator('#edit')).toHaveText('Unsaved');
    await expect(frame.locator('#siteNav a', { hasText: 'Renamed' })).toHaveCount(1);
    expect(await frame.locator('#answer').evaluate(() => location.hash)).toBe('#answer');
    await expect(second.reader.locator('#edit')).toHaveCount(0);

    await page.evaluate(
        id => (window as any).eXeLearning.app.project._yjsBridge.structureBinding.deletePage(id),
        lesson,
    );
    await expect(frame.locator('#lesson-link')).toBeVisible();
    expect(await frame.locator('#lesson-link').evaluate(() => location.hash)).toBe('');
    await page.locator('#previewsidenavclose').click();
    await expect(first.reader.locator('#lesson-link')).toBeVisible();
    await expect(second.reader.locator('#answer')).toBeVisible();
    await first.reader.locator('#lesson-link').click();
    await expect(first.reader.locator('#intro')).toBeVisible();
    await first.tab.close();
    await second.tab.close();
});
