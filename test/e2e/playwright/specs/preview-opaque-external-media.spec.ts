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
 * External video in the isolated ("opaque") editor preview.
 *
 * A provider's player does not work inside a sandboxed document without an origin, so the
 * isolated preview uses the shared external-media family the way a host plugin does: the
 * snapshot carries the child, which offers the embed as a box with a button, and the editor
 * page is the host, which plays what the button asks for in a panel of its own above the
 * preview frame, with the link to the provider's page beside the player.
 *
 * The provider is scripted (helpers/scripted-video-provider.ts): nothing here leaves the
 * machine. The assertions do not depend on the transport, so the same flow holds for the
 * capability URL (server) and for the inlined `srcdoc` document (static).
 */
const VIDEO = 'aqz-KE-bpKQ';

/**
 * A YouTube embed, and a script. The script is what makes the editor offer the isolated
 * preview at all: a provider's embed on its own is not active content, and plays inline in
 * the default (filtered) preview.
 */
const COMPONENT_HTML = `
<div id="media-content">
    <script>document.body.setAttribute('data-marker', 'ran');</script>
    <iframe title="A film" src="https://www.youtube.com/embed/${VIDEO}" width="480" height="270"></iframe>
</div>`;

const INLINE_EMBED = '<!doctype html><meta charset="utf-8"><title>Inline embed</title>inline embed';

const AUTHORED_EMBED = 'iframe[src*="youtube.com/embed/"]';
const MEDIA_CONTAINER = '#previewsidenav .preview-panel-body > .preview-media-panel';
const PLAYER = `${MEDIA_CONTAINER} .exe-media-panel iframe`;
const PINNED_PLAYER = '#preview-pinned-container .preview-pinned-body > .preview-media-panel .exe-media-panel iframe';

test.describe('Isolated preview — external video on demand', () => {
    test('plays an external video in a panel above the preview, and leaves nothing behind', async ({
        authenticatedPage,
        createProject,
    }) => {
        const page = authenticatedPage;
        const projectUuid = await createProject(page, 'Preview opaque external media');
        await gotoWorkarea(page, projectUuid);
        await waitForAppReady(page);
        await selectFirstPage(page);
        await page.evaluate(html => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            const pageId = bridge.documentManager.getNavigation().get(0).get('id');
            const blockId = bridge.structureBinding.createBlock(pageId, 'External video');
            bridge.structureBinding.createComponent(pageId, blockId, 'text', { htmlContent: html });
        }, COMPONENT_HTML);

        const provider = await installProvider(page);
        // The embed as authored, which the default preview frames: answered here too.
        await page.route('https://www.youtube.com/embed/**', route =>
            route.fulfill({ contentType: 'text/html; charset=utf-8', body: INLINE_EMBED }),
        );

        await page.locator('#head-bottom-preview').click();
        await openPreviewPanel(page);
        const frame = getPreviewFrame(page);
        const media = page.locator(MEDIA_CONTAINER);
        const facade = frame.locator('[data-exe-embed-facade]');

        // Default (filtered) preview: the embed is the author's own frame, and the editor
        // page plays nothing for it.
        await expect(frame.frameLocator(AUTHORED_EMBED).locator('body')).toContainText('inline embed');
        await expect(facade).toHaveCount(0);
        await expect(page.locator('.preview-media-panel')).toHaveCount(0);
        const requestsBeforeIsolation = provider.providerRequests.length;

        // Enable the isolated preview.
        const warning = page.locator('#preview-active-content-button');
        await expect(warning).toBeVisible();
        await warning.click();
        await page.locator('#modalConfirm').getByRole('button', { name: 'Allow external scripts' }).click();
        await expect(warning).toHaveAttribute('aria-pressed', 'true');
        // The choice is recorded first; the frame loses its origin when the snapshot is in.
        await expect(page.locator('#preview-iframe')).not.toHaveAttribute('sandbox', /allow-same-origin/);

        // The author's script runs, and the embed is a box that asked nobody for anything.
        await expect.poll(() => frame.locator('body').getAttribute('data-marker')).toBe('ran');
        await expect(facade).toHaveCount(1);
        await expect(facade).toHaveAttribute('data-exe-embed-facade', 'idle');
        await expect(frame.locator('iframe[src]')).toHaveCount(0);
        // It says whose video it is. The link is the editor page's to offer, beside the
        // player: a tab opened from the sandbox would not load the provider's page.
        await expect(facade).toContainText('www.youtube.com');
        await expect(facade.locator('a')).toHaveCount(0);
        await expect(page.locator(PLAYER)).toHaveCount(0);
        await expect(page.locator(`${MEDIA_CONTAINER}[data-exe-media-open]`)).toHaveCount(0);
        // Nothing has been asked of the provider: not a player by the editor page, and not
        // the author's frame by the snapshot, whose address was set aside before it loaded.
        expect(provider.playerLoads).toEqual([]);
        expect(provider.providerRequests.slice(requestsBeforeIsolation)).toEqual([]);

        // Its button has the editor page play the video, in the panel above the frame.
        await facade.locator('button').click();
        const player = await scriptedPlayerFrame(page, PLAYER);
        expect(player.url()).toMatch(new RegExp(`^https://www\\.youtube-nocookie\\.com/embed/${VIDEO}`));
        await expect(page.locator(PLAYER)).toHaveAttribute('src', /^https:\/\/www\.youtube-nocookie\.com\/embed\//);
        await expect(media.locator('.exe-media-panel__link')).toHaveAttribute(
            'href',
            `https://www.youtube.com/watch?v=${VIDEO}`,
        );
        await expect(media).toHaveAttribute('data-exe-media-open', 'true');
        await expect(facade).toHaveAttribute('data-exe-embed-facade', 'open');
        const mediaBox = await media.boundingBox();
        const frameBox = await page.locator('#preview-iframe').boundingBox();
        expect(mediaBox && frameBox && mediaBox.y + mediaBox.height <= frameBox.y + 1).toBe(true);
        expect(frameBox?.height ?? 0).toBeGreaterThan(100);

        // Closing the panel removes the player, and the box offers the video again.
        await media.locator('.exe-media-panel__close').click();
        await expect(page.locator(PLAYER)).toHaveCount(0);
        await expect(page.locator(`${MEDIA_CONTAINER}[data-exe-media-open]`)).toHaveCount(0);
        await expect(facade).toHaveAttribute('data-exe-embed-facade', 'idle');

        // Pinned beside the editor, the box plays in the pinned preview's own panel, and
        // unpinning takes that player away. (The slide-out frame keeps the document it had
        // until unpinning refreshes it: marked, so the test waits for the new one.)
        await frame.locator('body').evaluate(body => body.setAttribute('data-before-pin', ''));
        await page.locator('#preview-pin-button').click();
        const pinnedFacade = page.frameLocator('#preview-pinned-iframe').locator('[data-exe-embed-facade]');
        await expect(pinnedFacade).toHaveCount(1);
        await pinnedFacade.locator('button').click();
        await scriptedPlayerFrame(page, PINNED_PLAYER);
        await expect(page.locator(PLAYER)).toHaveCount(0);
        await page.locator('#preview-unpin-button').click();
        await expect(page.locator(PINNED_PLAYER)).toHaveCount(0);
        await expect(frame.locator('body[data-before-pin]')).toHaveCount(0);
        await expect(facade).toHaveCount(1);

        // Back to the default preview with a video open: no panel and no box are left, and
        // the embed is the author's own frame again.
        await facade.locator('button').click();
        await scriptedPlayerFrame(page, PLAYER);
        await warning.click();
        await page.locator('#modalConfirm').getByRole('button', { name: 'Block external scripts' }).click();
        await expect(warning).toHaveAttribute('aria-pressed', 'false');
        await expect(page.locator('.exe-media-panel')).toHaveCount(0);
        await expect(page.locator('.preview-media-panel[data-exe-media-open]')).toHaveCount(0);
        await expect(frame.frameLocator(AUTHORED_EMBED).locator('body')).toContainText('inline embed');
        await expect(facade).toHaveCount(0);
        await expect
            .poll(async () => (await page.locator('#preview-iframe').getAttribute('sandbox')) ?? '')
            .toContain('allow-same-origin');
    });
});
