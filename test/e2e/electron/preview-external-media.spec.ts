import { _electron as electron, expect, test, type ElectronApplication, type Frame, type Page } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { storedIdevice } from '../playwright/helpers/idevice-clock-helpers';
import { DEMO, FILM } from '../playwright/helpers/opaque-reader';
import {
    apart,
    BESIDE_NOTE,
    commandsOf,
    installProvider,
    report,
    scriptedPlayerFrame,
} from '../playwright/helpers/scripted-video-provider';

/**
 * External and interactive video in the desktop app's isolated preview.
 *
 * The opaque frame contains the shared child. The editor page (app://localhost)
 * is its host. The video plays in place: an ordinary embed in its box, and the video of
 * the Interactive Video iDevice in the iDevice's own video area, beside its questions.
 *
 * The first test scripts the provider and leaves the machine alone. The second asks YouTube
 * itself, to see that the desktop app's player is not refused where a `file://` or custom
 * scheme page usually is (error 153); it runs instead of the first with EXE_LIVE_PROVIDERS=1.
 *
 * Needs `dist/static` (make build-static) and the `electron` package.
 */

const ROOT = resolve(__dirname, '../../..');
const LIVE = process.env.EXE_LIVE_PROVIDERS === '1';

/** An authored embed and a marker for script execution. */
const TEXT_HTML = `
<div id="media-content">
<script>document.body.setAttribute('data-marker', 'ran');</script>
<iframe title="A film" src="https://www.youtube.com/embed/${DEMO}" width="480" height="270"></iframe>
</div>`;

/** The panel beside the preview, where a video with no place in the content is shown. */
const SIDE_PANEL = '#previewsidenav .preview-panel-body > .preview-media-panel';
/** The editor page's player over the content, and the provider frame in it. */
const INLINE = '#previewsidenav .preview-panel-body .exe-media-inline';
const PLAYER = `${INLINE} .exe-media-panel iframe`;
/** The editor page's own Play control, drawn when the app refuses to start the video. */
const HOST_PLAY = '#previewsidenav .exe-media-clip .exe-media-panel__play';

let app: ElectronApplication;
let page: Page;

const preview = () => page.frameLocator('#preview-iframe');
const video = () => preview().locator('.exe-interactive-video');

test.beforeAll(async () => {
    // A profile of its own: the developer's holds the resources of whichever build ran last.
    app = await electron.launch({
        args: ['./app', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'exe-electron-e2e-'))}`],
        cwd: ROOT,
        env: { ...process.env, CI: '1' },
    });
    page = await app.firstWindow();
    await page.waitForFunction(() => Boolean((window as any).eXeLearning?.app?.project?._yjsBridge), undefined, {
        timeout: 60_000,
    });
    await page.locator('#head-bottom-preview').waitFor({ state: 'visible', timeout: 60_000 });

    // One page: the pasted embed, and the stored interactive video, whose single-choice
    // question ("1+1 =") is at its fifth second.
    await page.evaluate(
        ({ html, interactive }) => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            const pageId = bridge.documentManager.getNavigation().get(0).get('id');
            const binding = bridge.structureBinding;
            binding.createComponent(pageId, binding.createBlock(pageId, 'A pasted embed'), 'text', {
                htmlContent: html,
            });
            binding.createComponent(pageId, binding.createBlock(pageId, 'Video'), 'interactive-video', {
                htmlContent: interactive,
            });
        },
        { html: TEXT_HTML, interactive: storedIdevice('interactive-video').html.replaceAll('v_rGjOBtvhI', FILM) },
    );
});

test.afterAll(async () => {
    if (!app) return;
    // The seeded project has unsaved changes, so a normal close would stop at the editor's
    // native "unsaved changes" dialog; destroy the windows instead, then quit.
    await app
        .evaluate(({ BrowserWindow }) => {
            for (const win of BrowserWindow.getAllWindows()) win.destroy();
        })
        .catch(() => {});
    await app.close();
});

/** Open the isolated preview and start the interactive video. */
async function isolateAndStart(): Promise<void> {
    await page.locator('#head-bottom-preview').click();
    await expect(page.locator('#previewsidenav')).toHaveClass(/active/);
    const warning = page.locator('#preview-active-content-button');
    await expect(warning).toBeVisible({ timeout: 60_000 });
    await expect(warning).not.toHaveAttribute('aria-pressed');
    await expect(page.locator('#preview-iframe')).toHaveAttribute('src', /^data:text\/html/);
    await expect(page.locator('#preview-iframe')).not.toHaveAttribute('sandbox', /allow-same-origin/);
    await expect.poll(() => preview().locator('body').getAttribute('data-marker'), { timeout: 30_000 }).toBe('ran');

    // In the snapshot nothing is a provider's frame, and the editor page shows no player.
    await expect(preview().locator('[data-exe-embed-facade]')).toHaveCount(1);
    await expect(preview().locator('iframe[src]')).toHaveCount(0);
    await expect(page.locator(PLAYER)).toHaveCount(0);

    // The iDevice shows its link before it has its player, which it looks for twice a second.
    await expect
        .poll(() =>
            preview()
                .locator('body')
                .evaluate(() => typeof (window as any).$interactivevideo.player?.playVideo),
        )
        .toBe('function');
    await expect(preview().locator('script[src*="youtube.com/iframe_api"]')).toHaveCount(0);
    await video().locator('#start-link').click();
    await expect(page.locator(PLAYER)).toHaveCount(1);
    expect(await page.evaluate(() => window.origin)).toBe('app://localhost');
}

test('the editor keeps embeds in place and interactive video questions visible', async () => {
    test.skip(LIVE, 'the live run asks the provider instead');
    test.setTimeout(180_000);
    // The provider answers as it does where a video is let start: left without an answer, the
    // editor page offers its own Play control over the video.
    const provider = await installProvider(page, { autoplay: true });
    await page.route('https://www.youtube.com/iframe_api', route =>
        route.fulfill({ contentType: 'text/javascript', body: '' }),
    );
    // Avoid loading a live player in the authoring area.
    await page.route('https://www.youtube.com/embed/**', route =>
        route.fulfill({ contentType: 'text/html; charset=utf-8', body: 'inline embed' }),
    );

    await isolateAndStart();

    // The interactive video asked the editor page for its player, and that is the one load.
    const player = await scriptedPlayerFrame(page, PLAYER);
    expect(provider.playerLoads).toHaveLength(1);
    expect(player.url()).toMatch(new RegExp(`^https://www\\.youtube-nocookie\\.com/embed/${FILM}\\?`));
    await expect(page.locator(INLINE)).toHaveAttribute('data-exe-media-open', 'true');
    // The player is the iDevice's video area: over it and of its size, with no bar of the
    // editor's and nothing beside the preview. The video area does not say the video is elsewhere.
    await expect
        .poll(() => apart(page.locator(INLINE), preview().locator('.exe-interactive-video #player')))
        .toBeLessThan(1.5);
    await expect(video().locator('#player')).toBeEmpty();
    await expect(preview().getByText(BESIDE_NOTE)).toHaveCount(0);
    await expect(page.locator(`${INLINE} .exe-media-panel__bar`)).toHaveCount(0);
    await expect(page.locator(`${SIDE_PANEL} iframe`)).toHaveCount(0);

    // … follows the time it reports, asks its question at its second, and pauses that player.
    await report(player, { currentTime: 3, duration: 60, playerState: 1 });
    await expect
        .poll(() =>
            preview()
                .locator('body')
                .evaluate(() => (window as any).InteractiveVideo.slides[0].current),
        )
        .toBe(false);
    await expect(video().locator('.question')).toHaveCount(0);
    await report(player, { currentTime: 5.2, duration: 60 });
    await expect(video().locator('.question')).toContainText('1+1');
    await expect.poll(() => commandsOf(player)).toContain('pauseVideo');
    // The question opens beside the video, which moves over, and the player with it.
    await expect
        .poll(() => apart(page.locator(INLINE), preview().locator('.exe-interactive-video #player')))
        .toBeLessThan(1.5);

    // The pasted embed takes the one player the editor page has, and plays in its own box.
    const facade = preview().locator('[data-exe-embed-facade]');
    await facade.locator('button').click();
    const slot = page.locator(INLINE);
    await expect(slot.locator('iframe')).toHaveAttribute('src', new RegExp(`/embed/${DEMO}\\?`));
    await expect(page.locator(PLAYER)).toHaveCount(1);
    await expect
        .poll(() => apart(page.locator(INLINE), preview().locator('[data-exe-embed-facade]')))
        .toBeLessThan(1.5);
    await expect(slot.locator('.exe-media-panel__bar')).toHaveCount(0);
    await slot.locator('.exe-media-panel').press('Escape');
    await expect(slot).toHaveCount(0);
    await expect(facade).toHaveAttribute('data-exe-embed-facade', 'idle');
});

test('YouTube itself plays in the editor page and stops at the question', async () => {
    test.skip(!LIVE, 'asks the live provider: set EXE_LIVE_PROVIDERS=1');
    test.setTimeout(240_000);
    await isolateAndStart();

    const playing = async (): Promise<{ time: number; paused: boolean; refused: boolean } | null> => {
        const frame: Frame | null | undefined = await (await page.locator(PLAYER).elementHandle())?.contentFrame();
        if (!frame) return null;
        return frame
            .evaluate(() => {
                const element = document.querySelector('video');
                const refused = Boolean(document.querySelector('.ytp-error'));
                return element ? { time: element.currentTime, paused: element.paused, refused } : null;
            })
            .catch(() => null);
    };

    // Not refused (error 153 is what a page with no usable referrer gets), and playing.
    await expect.poll(async () => (await playing()) !== null, { timeout: 30_000 }).toBe(true);
    const hostPlay = page.locator(HOST_PLAY);
    await expect
        .poll(async () => (await playing())?.paused === false || (await hostPlay.isVisible()), { timeout: 30_000 })
        .toBe(true);
    if ((await playing())?.paused !== false) await hostPlay.click();
    expect((await playing())?.refused).toBe(false);
    await expect.poll(async () => (await playing())?.time ?? 0, { timeout: 30_000 }).toBeGreaterThan(0.5);

    // The question at five seconds pauses the provider's own player.
    await expect(video().locator('.question')).toContainText('1+1', { timeout: 60_000 });
    await expect.poll(async () => (await playing())?.paused, { timeout: 15_000 }).toBe(true);
    const pausedAt = (await playing())?.time ?? 0;
    expect(pausedAt).toBeGreaterThanOrEqual(4);
    expect(pausedAt).toBeLessThan(9);
});
