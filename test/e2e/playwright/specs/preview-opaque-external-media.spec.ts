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
 * Standalone embedded video in the opaque preview. The editor owns the provider
 * frame, and the course supplies its on-screen position.
 */
const VIDEO = 'aqz-KE-bpKQ';

const COMPONENT_HTML = `
<div id="media-content">
    <script>document.body.setAttribute('data-marker', 'ran');</script>
    <iframe title="A film" src="https://www.youtube.com/embed/${VIDEO}" width="480" height="270"></iframe>
</div>`;

const MEDIA_CONTAINER = '#previewsidenav .preview-panel-body .exe-media-inline';
const PLAYER = `${MEDIA_CONTAINER} .exe-media-panel iframe`;
const PINNED_PLAYER = '#preview-pinned-container .preview-pinned-body .exe-media-inline .exe-media-panel iframe';

test.describe('Isolated preview — external video on demand', () => {
    test('keeps an external video in its original slot and removes it on close', async ({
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
        const requestsBeforeIsolation = provider.providerRequests.length;
        await page.locator('#head-bottom-preview').click();
        await openPreviewPanel(page);
        const frame = getPreviewFrame(page);
        const media = page.locator(MEDIA_CONTAINER);
        const facade = frame.locator('[data-exe-embed-facade]');

        await expect(page.locator('#preview-iframe')).not.toHaveAttribute('sandbox', /allow-same-origin/);

        // The author's script runs, and the embed is a box that asked nobody for anything.
        await expect.poll(() => frame.locator('body').getAttribute('data-marker')).toBe('ran');
        await expect(facade).toHaveCount(1);
        await expect(facade).toHaveAttribute('data-exe-embed-facade', 'idle');
        await expect(frame.locator('iframe[src]')).toHaveCount(0);
        // The course names the provider without linking from the sandbox.
        await expect(facade).toContainText('www.youtube.com');
        await expect(facade.locator('a')).toHaveCount(0);
        await expect(page.locator(PLAYER)).toHaveCount(0);
        await expect(page.locator(`${MEDIA_CONTAINER}[data-exe-media-open]`)).toHaveCount(0);
        // Nothing has been asked of the provider: not a player by the editor page, and not
        // the author's frame by the snapshot, whose address was set aside before it loaded.
        expect(provider.playerLoads).toEqual([]);
        expect(provider.providerRequests.slice(requestsBeforeIsolation)).toEqual([]);

        const before = await page.locator('#preview-iframe').boundingBox();
        await facade.locator('button').click();
        const player = await scriptedPlayerFrame(page, PLAYER);
        expect(player.url()).toMatch(new RegExp(`^https://www\\.youtube-nocookie\\.com/embed/${VIDEO}`));
        await expect(page.locator(PLAYER)).toHaveAttribute('src', /^https:\/\/www\.youtube-nocookie\.com\/embed\//);
        await expect(media.locator('.exe-media-panel__bar')).toHaveCount(0);
        await expect(media).toHaveAttribute('data-exe-media-open', 'true');
        await expect(facade).toHaveAttribute('data-exe-embed-facade', 'open');
        expect(await page.locator('#preview-iframe').boundingBox()).toEqual(before);
        const box = await facade.boundingBox();
        const playerBox = await page.locator(PLAYER).boundingBox();
        expect(box).toBeTruthy();
        expect(playerBox).toBeTruthy();
        for (const key of ['x', 'y', 'width', 'height'] as const) {
            expect(Math.abs(playerBox![key] - box![key])).toBeLessThan(1.5);
        }

        // Closing the panel removes the player, and the box offers the video again.
        await media.locator('.exe-media-panel').press('Escape');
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

        await facade.locator('button').click();
        await scriptedPlayerFrame(page, PLAYER);
        await page.locator('#previewsidenavclose').click();
        await expect(page.locator('.exe-media-panel')).toHaveCount(0);
        await expect(page.locator('.preview-media-panel[data-exe-media-open]')).toHaveCount(0);
    });
});
