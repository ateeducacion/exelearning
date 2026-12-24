import type { Frame, Page } from '@playwright/test';

import { test, expect, skipInStaticMode } from '../fixtures/auth.fixture';
import { storedIdevice } from '../helpers/idevice-clock-helpers';
import { DEMO, FILM, INLINE_PLAYER, INLINE_PLAYER_FRAME, routeViewerBuild } from '../helpers/opaque-reader';
import {
    apart,
    BESIDE_NOTE,
    commandsOf,
    installProvider,
    playerIsBuilt,
    report,
    scriptedPlayerFrame,
} from '../helpers/scripted-video-provider';
import { ShareModalPage } from '../pages/share-modal.page';
import { waitForAppReady, saveProject, selectFirstPage } from '../helpers/workarea-helpers';

/**
 * Public view isolation tests.
 *
 * The public read-only viewer serves author-provided HTML/JS. It must run in an
 * OPAQUE ORIGIN (sandboxed iframe without `allow-same-origin`) so the content can
 * never reach the authenticated session, cookies, IndexedDB, the API or the
 * parent window — not even in fullscreen, and even if the content URL is opened
 * directly. The opaque origin is a property of the document itself, so it is
 * unaffected by fullscreen; asserting `window.origin === 'null'` covers that case.
 *
 * Requires the server API (project creation + public view), so it is skipped in
 * static mode.
 *
 * A provider's player cannot run in that document. The viewer page plays the video instead,
 * in the place the content has for it. The provider is scripted
 * (helpers/scripted-video-provider.ts).
 */

/**
 * Two YouTube videos in the author's content: one written as an embed, and one the author's
 * own script puts in the page when its button is pressed, as a lightbox does.
 */
const VIDEOS = `
<p><iframe class="written" src="https://www.youtube.com/embed/${DEMO}" width="320" height="180"></iframe></p>
<p><button id="show-film" type="button" onclick="
    const film = document.createElement('iframe');
    film.className = 'pressed';
    film.src = 'https://www.youtube.com/embed/${FILM}';
    film.width = '426';
    film.height = '240';
    this.after(film);
">Show the film</button></p>`;
/** The boxes that stand for them in the published course. */
const WRITTEN = '.written[data-exe-embed-facade]';
const PRESSED = '.pressed[data-exe-embed-facade]';

/** Save the project, turn its public read-only link on, and read the link. */
async function publish(page: Page): Promise<string> {
    await saveProject(page);
    const shareModal = new ShareModalPage(page);
    await page.locator('#head-top-share-button').click();
    await shareModal.waitForOpen();
    await shareModal.setPublicView('enabled');

    let publicUrl = '';
    await expect(async () => {
        publicUrl = await shareModal.getPublicViewerLink();
        expect(publicUrl).toContain('/view/');
    }).toPass();
    await shareModal.close();
    return publicUrl;
}

/** The published course: the document in the viewer page's sandboxed frame. */
async function courseFrame(page: Page): Promise<Frame> {
    await expect(page.locator('#viewer-iframe')).toBeVisible();
    const frame = await (await page.locator('#viewer-iframe').elementHandle())?.contentFrame();
    if (!frame) throw new Error('the viewer frame has no document');
    return frame;
}

test.describe('Public view isolation (opaque-origin sandbox)', () => {
    test.beforeEach(async ({}, testInfo) => {
        skipInStaticMode(test, testInfo, 'Server API for public view');
    });

    test('published content runs in an opaque origin and cannot reach the session', async ({
        authenticatedPage,
        createProject,
    }) => {
        const page = authenticatedPage;
        await routeViewerBuild(page);
        // The editor shows the author's embed as it is, and the published course asks for the
        // frame its script writes before that frame becomes a box. Answered here, with nothing.
        await page.route('https://www.youtube.com/embed/**', route =>
            route.fulfill({ contentType: 'text/html; charset=utf-8', body: '' }),
        );

        // Create and persist a project so the server can build its export.
        const uuid = await createProject(page, 'Public Isolation Project');
        await page.goto(`/workarea?project=${uuid}`);
        await waitForAppReady(page);
        await selectFirstPage(page);
        const clientId = crypto.randomUUID();
        const movie = await page.request.post(`/api/projects/${uuid}/assets`, {
            multipart: {
                clientId,
                file: { name: 'movie.mp4', mimeType: 'video/mp4', buffer: Buffer.from('0123456789') },
            },
        });
        expect(movie.ok()).toBe(true);
        await page.evaluate(
            ({ id, videos }) => {
                const bridge = (window as any).eXeLearning.app.project._yjsBridge;
                const pageId = bridge.documentManager.getNavigation().get(0).get('id');
                const block = bridge.structureBinding.createBlock(pageId, 'Published video');
                bridge.structureBinding.createComponent(pageId, block, 'text', {
                    htmlContent: '<video controls preload="none" src="asset://' + id + '"></video>' + videos,
                });
            },
            { id: clientId, videos: VIDEOS },
        );

        // Enable the public read-only link and read its URL.
        const publicUrl = await publish(page);
        const publicViewId = publicUrl.split('/view/')[1].replace(/\/.*$/, '').replace(/\/$/, '');

        // R3: the content response itself carries the `sandbox` CSP directive, so
        // it stays opaque even if opened directly (new tab / fullscreen / raw URL).
        const contentResp = await page.request.get(`/view/${publicViewId}/_/index.html`);
        expect(contentResp.status()).toBe(200);
        const csp = contentResp.headers()['content-security-policy'] ?? '';
        expect(csp).toContain('sandbox allow-scripts');
        expect(csp).not.toContain('allow-same-origin');
        expect(contentResp.headers()['x-content-type-options']).toBe('nosniff');

        const url = `/view/${publicViewId}/_/content/resources/movie.mp4`;
        const head = await page.request.head(url);
        expect(head.status()).toBe(200);
        expect(head.headers()['content-length']).toBe('10');
        const partial = await page.request.get(url, { headers: { Range: 'bytes=4-6' } });
        expect(partial.status()).toBe(206);
        expect(partial.headers()['content-range']).toBe('bytes 4-6/10');
        expect(partial.headers()['content-security-policy']).toBe(csp);
        expect(await partial.text()).toBe('456');
        const stale = await page.request.get(url, { headers: { Range: 'bytes=4-6', 'If-Range': '"older"' } });
        expect(stale.status()).toBe(200);
        expect(await stale.text()).toBe('0123456789');
        const outside = await page.request.get(url, { headers: { Range: 'bytes=10-' } });
        expect(outside.status()).toBe(416);
        expect(outside.headers()['content-range']).toBe('bytes */10');

        // Open the public viewer page and verify the iframe is sandboxed without
        // allow-same-origin. The editor is left first: it shows the author's embed as it is
        // and may still be asking the provider for it, and what is counted from here on has
        // to be the published page's alone.
        await page.goto('about:blank');
        const providers = await installProvider(page);
        await page.goto(publicUrl);
        const iframeEl = page.locator('#viewer-iframe');
        const sandboxAttr = await iframeEl.getAttribute('sandbox');
        expect(sandboxAttr).toContain('allow-scripts');
        expect(sandboxAttr).not.toContain('allow-same-origin');
        // Do not leak the public URL as Referer to external resources.
        expect(await iframeEl.getAttribute('referrerpolicy')).toBe('no-referrer');

        // Probe isolation from INSIDE the content frame.
        const frame = await courseFrame(page);

        await expect(frame.locator('video')).toHaveAttribute('src', /content\/resources\/movie\.mp4$/);
        const probe = await frame.evaluate(() => {
            const out = { origin: '', parentBlocked: false, cookieBlocked: false, idbBlocked: false };
            // Opaque origins report 'null'.
            out.origin = String(window.origin);
            try {
                // Reaching the parent (app origin) must throw SecurityError.
                void window.parent.location.href;
            } catch {
                out.parentBlocked = true;
            }
            try {
                void document.cookie;
            } catch {
                out.cookieBlocked = true;
            }
            try {
                if (!window.indexedDB) {
                    out.idbBlocked = true;
                } else {
                    window.indexedDB.open('exelearning');
                }
            } catch {
                out.idbBlocked = true;
            }
            return out;
        });

        // Core isolation guarantees.
        expect(probe.origin).toBe('null');
        expect(probe.parentBlocked).toBe(true);
        expect(probe.cookieBlocked).toBe(true);
        // Isolated as it is, the course may still go fullscreen, as a game of its own does.
        expect(await frame.evaluate(() => document.fullscreenEnabled)).toBe(true);

        // An embed the author wrote is a box of the frame's size with a button, and nothing has
        // been asked of the provider. Pressed, it reaches the paired player: the viewer page
        // plays the video in the box.
        const written = frame.locator(WRITTEN);
        await expect(written).toHaveAttribute('data-exe-embed-facade', 'idle');
        await expect(written.locator('button')).toBeVisible();
        await expect(written).toHaveCSS('width', '320px');
        await expect(written).toHaveCSS('height', '180px');
        await expect(frame.locator('iframe')).toHaveCount(0);
        expect(providers.providerRequests).toEqual([]);
        await written.locator('button').click();
        const demo = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(new URL(demo.url()).hostname).toBe('www.youtube-nocookie.com');
        expect(new URL(demo.url()).pathname).toBe(`/embed/${DEMO}`);
        await expect(written).toHaveAttribute('data-exe-embed-facade', 'open');
        await expect.poll(() => apart(page.locator(INLINE_PLAYER), frame.locator(WRITTEN))).toBeLessThan(1.5);

        // A frame the content adds while a press is being answered needs no second press: the
        // viewer page plays it at once, in the frame's place. It takes the one player there is,
        // and the box of the video before it offers that video again.
        await frame.locator('#show-film').click();
        const pressed = frame.locator(PRESSED);
        await expect(pressed).toHaveAttribute('data-exe-embed-facade', 'open');
        await expect(written).toHaveAttribute('data-exe-embed-facade', 'idle');
        const film = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(new URL(film.url()).hostname).toBe('www.youtube-nocookie.com');
        expect(new URL(film.url()).pathname).toBe(`/embed/${FILM}`);
        await expect(frame.locator('iframe')).toHaveCount(0);
        await expect.poll(() => apart(page.locator(INLINE_PLAYER), frame.locator(PRESSED))).toBeLessThan(1.5);
        await expect(pressed).toHaveCSS('width', '426px');
        await expect(pressed).toHaveCSS('height', '240px');
        expect(providers.playerLoads).toHaveLength(2);
        expect(await frame.evaluate(() => window.origin)).toBe('null');
    });

    test("a video an iDevice drives plays in the iDevice's own video area", async ({
        authenticatedPage: page,
        createProject,
    }) => {
        await routeViewerBuild(page);
        const uuid = await createProject(page, 'Public Interactive Video');
        await page.goto(`/workarea?project=${uuid}`);
        await waitForAppReady(page);
        await selectFirstPage(page);
        // The stored iDevice: a YouTube video with a single-choice question, "1+1 =", at its
        // fifth second.
        await page.evaluate(html => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            const pageId = bridge.documentManager.getNavigation().get(0).get('id');
            const binding = bridge.structureBinding;
            binding.createComponent(pageId, binding.createBlock(pageId, 'Video'), 'interactive-video', {
                htmlContent: html,
            });
        }, storedIdevice('interactive-video').html);
        const publicUrl = await publish(page);

        const providers = await installProvider(page, { autoplay: true });
        // The iDevice's script asks YouTube for its API wherever it runs. Answered with nothing:
        // the player it gets is the one the viewer page plays for it.
        await page.route('https://www.youtube.com/iframe_api', route =>
            route.fulfill({ contentType: 'text/javascript', body: '' }),
        );
        await page.goto(publicUrl);
        await expect(page.locator('#viewer-iframe')).not.toHaveAttribute('sandbox', /allow-same-origin/);
        const frame = await courseFrame(page);

        // The cover and the start link are the iDevice's own, and no box stands for the video.
        const start = frame.locator('.exe-interactive-video #start-link');
        await expect(start).toBeVisible();
        await expect(frame.locator('[data-exe-embed-facade]')).toHaveCount(0);
        expect(providers.playerLoads).toEqual([]);
        // (Its script shows the link before it has its player, which it looks for twice a second.)
        await playerIsBuilt(frame);
        await start.click();

        // The viewer page plays the video over the video area: same place, same size (the height
        // is the iDevice's, the width what the page leaves it), with no bar of the viewer's, no
        // box floating over the page, and no word of a video elsewhere.
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(new URL(player.url()).hostname).toBe('www.youtube-nocookie.com');
        const area = '.exe-interactive-video #player';
        await expect.poll(() => apart(page.locator(INLINE_PLAYER), frame.locator(area))).toBeLessThan(1.5);
        await expect(frame.locator(area)).toHaveCSS('height', '356px');
        await expect(frame.locator(area)).toBeEmpty();
        await expect(frame.getByText(BESIDE_NOTE)).toHaveCount(0);
        await expect(page.locator('.exe-media-float, .exe-media-panel__bar')).toHaveCount(0);

        // The iDevice drives it: at the question's second it shows the question and pauses the
        // video, which moves over to make room, and the player with it.
        await report(player, { currentTime: 3, duration: 60, playerState: 1 });
        await expect.poll(() => frame.evaluate(() => (window as any).InteractiveVideo.slides[0].current)).toBe(false);
        const before = await frame.locator(area).boundingBox();
        await report(player, { currentTime: 5.2, duration: 60 });
        await expect(frame.locator('.exe-interactive-video .question')).toContainText('1+1');
        await expect.poll(() => commandsOf(player)).toContain('pauseVideo');
        await expect.poll(async () => (await frame.locator(area).boundingBox())?.x).not.toBe(before?.x);
        await expect.poll(() => apart(page.locator(INLINE_PLAYER), frame.locator(area))).toBeLessThan(1.5);
        expect(providers.playerLoads).toHaveLength(1);
        expect(await frame.evaluate(() => window.origin)).toBe('null');
    });
});
