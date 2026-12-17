import { _electron as electron, expect, test, type ElectronApplication, type Frame, type Page } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { storedIdevice } from '../playwright/helpers/idevice-clock-helpers';
import {
    commandsOf,
    installProvider,
    report,
    scriptedPlayerFrame,
} from '../playwright/helpers/scripted-video-provider';

/**
 * External and interactive video in the desktop app's isolated preview.
 *
 * Enabled, the preview is a snapshot the main process serves on `preview://{id}`, sandboxed
 * without an origin (preview-scheme.spec.ts). No provider's player works in there, so the
 * snapshot carries the shared external-media child and the editor page (`app://localhost`)
 * is its host. The video plays in place for an ordinary embed. The Interactive Video
 * iDevice uses a separate panel so its questions remain visible in the course.
 *
 * The first test scripts the provider and leaves the machine alone. The second asks YouTube
 * itself, to see that the desktop app's player is not refused where a `file://` or custom
 * scheme page usually is (error 153); it runs instead of the first with EXE_LIVE_PROVIDERS=1.
 *
 * Needs `dist/static` (make build-static) and the `electron` package.
 */

const ROOT = resolve(__dirname, '../../..');
const LIVE = process.env.EXE_LIVE_PROVIDERS === '1';
const EMBED = 'M7lc1UVf-VE';
const VIDEO = 'aqz-KE-bpKQ';

/** An embed as an author pastes one, and a script: what makes the editor offer isolation. */
const TEXT_HTML = `
<div id="media-content">
<script>document.body.setAttribute('data-marker', 'ran');</script>
<iframe title="A film" src="https://www.youtube.com/embed/${EMBED}" width="480" height="270"></iframe>
</div>`;

const MEDIA = '#previewsidenav .preview-panel-body > .preview-media-panel';
const PLAYER = `${MEDIA} .exe-media-panel iframe`;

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
    await page
        .waitForFunction(() => !document.querySelector('#load-screen-main, .load-screen:not(.hidden)'), undefined, {
            timeout: 60_000,
        })
        .catch(() => {});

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
        { html: TEXT_HTML, interactive: storedIdevice('interactive-video').html.replaceAll('v_rGjOBtvhI', VIDEO) },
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

/** Open the preview, switch it to the isolated snapshot on `preview://`, and start the video. */
async function isolateAndStart(): Promise<void> {
    await page.locator('#head-bottom-preview').click();
    await expect(page.locator('#previewsidenav')).toHaveClass(/active/);
    const warning = page.locator('#preview-active-content-button');
    await expect(warning).toBeVisible({ timeout: 60_000 });
    await warning.click();
    // By its role in the dialog, not its label: the desktop app speaks the system's language.
    await page.locator('#modalConfirm button.confirm').click();
    await expect(warning).toHaveAttribute('aria-pressed', 'true');
    await expect
        .poll(async () => (await page.locator('#preview-iframe').getAttribute('src')) ?? '')
        .toMatch(/^preview:\/\/[0-9a-f]{32}\/index\.html$/);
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
    await video().locator('#start-link').click();
    await expect(page.locator(PLAYER)).toHaveCount(1);
    expect(await page.evaluate(() => window.origin)).toBe('app://localhost');
}

test('the editor keeps embeds in place and interactive video questions visible', async () => {
    test.skip(LIVE, 'the live run asks the provider instead');
    test.setTimeout(180_000);
    const provider = await installProvider(page);
    await page.route('https://www.youtube.com/iframe_api', route =>
        route.fulfill({ contentType: 'text/javascript', body: '' }),
    );
    // The embed as authored, which the default preview frames before isolation is enabled.
    await page.route('https://www.youtube.com/embed/**', route =>
        route.fulfill({ contentType: 'text/html; charset=utf-8', body: 'inline embed' }),
    );

    await isolateAndStart();

    // The interactive video asked the editor page for its player, and that is the one load.
    const player = await scriptedPlayerFrame(page, PLAYER);
    expect(provider.playerLoads).toHaveLength(1);
    expect(player.url()).toMatch(new RegExp(`^https://www\\.youtube-nocookie\\.com/embed/${VIDEO}\\?`));
    await expect(page.locator(MEDIA)).toHaveAttribute('data-exe-media-open', 'true');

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

    const facade = preview().locator('[data-exe-embed-facade]');
    await facade.locator('button').click();
    const slot = page.locator('#previewsidenav .exe-media-inline');
    await expect(slot.locator('iframe')).toHaveAttribute('src', new RegExp(`/embed/${EMBED}\\?`));
    await expect(page.locator(PLAYER)).toHaveCount(0);
    await expect
        .poll(async () => {
            const box = await facade.boundingBox();
            const surface = await slot.boundingBox();
            if (!box || !surface) return false;
            return (['x', 'y', 'width', 'height'] as const).every(key => Math.abs(surface[key] - box[key]) < 1.5);
        })
        .toBe(true);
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
    const hostPlay = page.locator(`${MEDIA} .exe-media-panel__play`);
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
