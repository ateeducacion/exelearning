import { test, expect } from '../fixtures/auth.fixture';
import { storedIdevice } from '../helpers/idevice-clock-helpers';
import { commandsOf, installProvider, report, scriptedPlayerFrame } from '../helpers/scripted-video-provider';
import {
    getPreviewFrame,
    gotoWorkarea,
    openPreviewPanel,
    selectFirstPage,
    waitForAppReady,
} from '../helpers/workarea-helpers';

/**
 * The Interactive Video iDevice in the isolated ("opaque") preview.
 *
 * Its script, unchanged, waits for YouTube's IFrame API and drives the player that API
 * gives it. In a sandboxed document that player cannot play, so the external-media child
 * gives the script the same four calls over the editor page's player
 * (src/shared/external-media/child/legacy-youtube.ts). Everything else is the iDevice's
 * own: the question shown at its second, the pause it asks for, the answer and the score.
 *
 * The provider is scripted (helpers/scripted-video-provider.ts): the test moves the clock.
 */
const VIDEO = 'v_rGjOBtvhI';

/** What makes the editor offer the isolated preview: an iDevice's own script is not author code. */
const AUTHOR_SCRIPT = `<div><script>document.body.setAttribute('data-marker', 'ran');</script><p>Notes</p></div>`;

const MEDIA_CONTAINER = '#previewsidenav .preview-panel-body > .preview-media-panel';
const PLAYER = `${MEDIA_CONTAINER} .exe-media-panel iframe`;

test.describe('Isolated preview — the Interactive Video iDevice', () => {
    test('plays in the editor page, and still asks its question at its second', async ({
        authenticatedPage: page,
        createProject,
    }) => {
        const projectUuid = await createProject(page, 'Preview opaque interactive video');
        await gotoWorkarea(page, projectUuid);
        await waitForAppReady(page);
        await selectFirstPage(page);
        // The stored iDevice: a YouTube video with a single-choice question, "1+1 =", at
        // its fifth second.
        await page.evaluate(
            ({ video, script }) => {
                const bridge = (window as any).eXeLearning.app.project._yjsBridge;
                const pageId = bridge.documentManager.getNavigation().get(0).get('id');
                const binding = bridge.structureBinding;
                binding.createComponent(pageId, binding.createBlock(pageId, 'Video'), 'interactive-video', {
                    htmlContent: video,
                });
                binding.createComponent(pageId, binding.createBlock(pageId, 'Notes'), 'text', { htmlContent: script });
            },
            { video: storedIdevice('interactive-video').html, script: AUTHOR_SCRIPT },
        );

        const provider = await installProvider(page);
        // The released script asks YouTube for its API wherever it runs. Answered with
        // nothing: the player it gets is the child's.
        await page.route('https://www.youtube.com/iframe_api', route =>
            route.fulfill({ contentType: 'text/javascript', body: '' }),
        );

        await page.locator('#head-bottom-preview').click();
        await openPreviewPanel(page);
        const warning = page.locator('#preview-active-content-button');
        await expect(warning).toBeVisible();
        await warning.click();
        await page.locator('#modalConfirm').getByRole('button', { name: 'Allow external scripts' }).click();
        await expect(warning).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('#preview-iframe')).not.toHaveAttribute('sandbox', /allow-same-origin/);

        const frame = getPreviewFrame(page);
        await expect.poll(() => frame.locator('body').getAttribute('data-marker')).toBe('ran');

        // The iDevice is as it always was: its own cover and start link, and no box in
        // place of the video. Nothing has been asked of the provider's player.
        const start = frame.locator('.exe-interactive-video #start-link');
        await expect(start).toBeVisible();
        await expect(frame.locator('[data-exe-embed-facade]')).toHaveCount(0);
        expect(provider.playerLoads).toEqual([]);

        // Starting it has the editor page play the video, driven by the iDevice. (Its script
        // shows the link before it has its player, which it looks for twice a second.)
        await expect
            .poll(() =>
                frame.locator('body').evaluate(() => typeof (window as any).$interactivevideo.player?.playVideo),
            )
            .toBe('function');
        await start.click();
        const player = await scriptedPlayerFrame(page, PLAYER);
        expect(player.url()).toMatch(new RegExp(`^https://www\\.youtube-nocookie\\.com/embed/${VIDEO}`));
        await expect(frame.locator('.exe-interactive-video #player [role="status"]')).toBeVisible();
        await expect(page.locator(`${MEDIA_CONTAINER} .exe-media-panel__link`)).toHaveAttribute(
            'href',
            `https://www.youtube.com/watch?v=${VIDEO}`,
        );

        // The clock reaches the question's second: the iDevice shows it and pauses the video.
        // (Its script reads the clock twice a second, and shows a slide it has seen not due.)
        await report(player, { currentTime: 3, duration: 60, playerState: 1 });
        await expect
            .poll(() => frame.locator('body').evaluate(() => (window as any).InteractiveVideo.slides[0].current))
            .toBe(false);
        await expect(frame.locator('.exe-interactive-video .question')).toHaveCount(0);
        await report(player, { currentTime: 5.2, duration: 60 });
        const question = frame.locator('.exe-interactive-video .question');
        await expect(question).toBeVisible();
        await expect(question).toContainText('1+1');
        await expect.poll(() => commandsOf(player)).toContain('pauseVideo');

        // The learner answers in the content, where the question is; the video is still
        // there beside it.
        await frame.locator('.exe-interactive-video .answers input[type="radio"]').first().check();
        await frame
            .locator('.exe-interactive-video .actions input[type="submit"], .exe-interactive-video .actions button')
            .first()
            .click();
        await expect(frame.locator('.exe-interactive-video [id$="singleChoiceFormMessage"]')).not.toBeEmpty();
        await expect(page.locator(PLAYER)).toHaveCount(1);
    });
});
