import { expect, type Page, test } from '@playwright/test';

import { DEMO, FILM, INLINE_PLAYER_FRAME, type OpenedPackage, openPackage } from '../../helpers/opaque-reader';
import {
    BESIDE_NOTE,
    callsOf,
    commandsOf,
    installProvider,
    type ProviderHarness,
    playerOf,
    scriptedPlayerFrame,
} from '../../helpers/scripted-video-provider';

/**
 * The Map iDevice of an exported package, in the isolated viewer.
 *
 * A point of the map can hold a YouTube clip, which the game plays in the dialog it opens over
 * the map. The course page is sandboxed and has no origin, so YouTube's player cannot run in
 * it. The viewer page mounts the player instead, and puts it over the dialog's video area:
 * there while the dialog shows a video, not shown when the dialog closes or shows a text.
 *
 * The package is exported from a fixture and shown by the released reader and bundles
 * (helpers/opaque-reader.ts). The provider is scripted, and answers as it does in a browser
 * that lets a video start.
 *
 * The fixture has three points: "The film" (a clip from second 10), "The demo" (another clip,
 * from second 30) and "Snowy peak" (a text). The game only shows them: it asks nothing, has
 * no score, and neither minimises nor changes to fullscreen while a point is open.
 */
const FIXTURE = 'game-mapa-walk';

const DIALOG = '#mapaFDetails-0';
const VIDEO = '#mapaVideoPoint-0';
const CLOSE = '#mapaLinkClose1-0';
const point = (index: number) => `#mapaMultimedia-0 .MQP-Point[data-number='${index}']`;

// Headless Firefox gives a fullscreen element a screen of its own, 1366 by 768 unless told
// otherwise, whatever the size of the window, and a click beyond the window's edge goes
// nowhere: the first point of the map is there. The screen is given the size of the viewer
// page, as in Chromium.
test.use({
    launchOptions: {
        env: { ...process.env, MOZ_HEADLESS_WIDTH: '1040', MOZ_HEADLESS_HEIGHT: '840' } as Record<string, string>,
    },
});

/**
 * Open the package and wait for the game to have its player: a point clicked before that
 * opens its dialog with an empty video area.
 */
async function open(page: Page): Promise<{ provider: ProviderHarness; reader: OpenedPackage }> {
    const provider = await installProvider(page, { autoplay: true });
    const reader = await openPackage(page, FIXTURE);
    await expect
        .poll(() => reader.course.evaluate(() => typeof (window as any).$eXeMapa?.options?.[0]?.player?.loadVideoById))
        .toBe('function');
    return { provider, reader };
}

/**
 * A real click on a point of the map, and the dialog the game opens for it.
 *
 * The game hides its points and draws them again when its picture loads and whenever its room
 * changes. A click that fell in between opens nothing, and is repeated.
 */
async function openPoint(reader: OpenedPackage, index: number, title: string): Promise<void> {
    const { course } = reader;
    await expect(async () => {
        await expect(course.locator(point(index))).toBeVisible({ timeout: 2000 });
        expect(await reader.clickAt(point(index))).toBe('course');
        await expect(course.locator(DIALOG)).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 15000 });
    await expect(course.locator('#mapaTitlePoint-0')).toHaveText(title);
}

/** A real click on the close button the dialog has in its corner, beside the video. */
async function closePoint(reader: OpenedPackage): Promise<void> {
    expect(await reader.clickAt(CLOSE)).toBe('course');
    await expect(reader.course.locator(DIALOG)).toBeHidden();
}

test.describe('Isolated viewer — the Map iDevice', () => {
    test('a video point plays in its dialog, and the dialog’s close button takes a real click', async ({ page }) => {
        const { provider, reader } = await open(page);
        const { course } = reader;
        await expect(page.locator('#course')).not.toHaveAttribute('sandbox', /allow-same-origin/);

        // As the page loads no point is open, so the video area has no place. The viewer shows
        // no player, and nothing has been asked of the provider.
        await expect(course.locator(VIDEO)).toBeHidden();
        await expect(reader.player).toHaveCount(0);
        expect(provider.providerRequests).toEqual([]);

        // The clip starts at the point's own second, without the provider's controls: the game asks for none.
        await openPoint(reader, 0, 'The film');
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(await playerOf(player)).toMatchObject({ videoId: FILM, start: '10', autoplay: '1', controls: '0' });

        // The viewer's player is the dialog's video area: same place, same size, and nothing written in it.
        await reader.expectPlayerOver(VIDEO, 1);
        await expect(course.locator(VIDEO)).toBeEmpty();
        await expect(course.getByText(BESIDE_NOTE)).toHaveCount(0);
        await expect(page.locator('.exe-media-float, .exe-media-panel__bar')).toHaveCount(0);
        // The game puts nothing over its video: a press on it is the provider's, as in an ordinary page.
        expect(await reader.targetAt(VIDEO)).toBe('player');

        // The close button is the game's. Its click closes the dialog, and the video stops and is not shown.
        await closePoint(reader);
        await reader.expectNoPlayerShown();
        await expect.poll(() => commandsOf(player)).toContain('pauseVideo');

        // A point with a text opens the same dialog with no video in it.
        await openPoint(reader, 2, 'Snowy peak');
        await expect(course.locator(DIALOG)).toContainText('It is colder high in the mountains');
        await expect(course.locator(VIDEO)).toBeHidden();
        await reader.expectNoPlayerShown();
        expect(provider.playerLoads).toHaveLength(1);
    });

    test('the next video point is loaded into the same provider frame, and the player is gone on another page', async ({
        page,
    }) => {
        const { provider, reader } = await open(page);
        await openPoint(reader, 0, 'The film');
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        await reader.expectPlayerOver(VIDEO, 1);
        await closePoint(reader);
        await reader.expectNoPlayerShown();

        // The second clip goes to the player that is there, from its own first second.
        await openPoint(reader, 1, 'The demo');
        await reader.expectPlayerOver(VIDEO, 1);
        await expect.poll(() => callsOf(player)).toContainEqual({ name: 'loadVideoById', args: [DEMO, 30] });
        expect((await playerOf(player)).videoId).toBe(DEMO);
        await expect(page.locator(INLINE_PLAYER_FRAME)).toHaveCount(1);
        expect(provider.playerLoads).toHaveLength(1);

        // Another page of the package has no video, and the viewer no player.
        await reader.goto('html/second-page.html');
        await expect(reader.course.locator('main')).toContainText('A page with no video.');
        await expect(reader.player).toHaveCount(0);
        await expect(page.locator('.exe-media-clip, .exe-media-float')).toHaveCount(0);
    });

    test('the player follows the dialog when the page scrolls and when the menu closes', async ({ page }) => {
        const { reader } = await open(page);
        const { course } = reader;
        await openPoint(reader, 0, 'The film');
        await reader.expectPlayerOver(VIDEO, 1);
        const atRest = await reader.boxOf(VIDEO);

        // Scrolled, the video area is higher in the frame, and so is the player. (A theme may
        // scroll smoothly: the video area is waited for, and then the player over it.)
        await course.evaluate(() => window.scrollBy({ top: 100, behavior: 'instant' }));
        await expect.poll(async () => (await reader.boxOf(VIDEO)).y).toBeCloseTo(atRest.y - 100, 0);
        await reader.expectPlayerOver(VIDEO, 1);

        // The menu closes and the map takes its room: the dialog moves across and grows, and the player with it.
        await course.locator('#siteNavToggler').click();
        await expect(course.locator('body')).toHaveClass(/siteNav-off/);
        await expect.poll(async () => (await reader.boxOf(VIDEO)).x).toBeLessThan(atRest.x - 50);
        await reader.expectPlayerOver(VIDEO, 1);
        expect((await reader.boxOf(VIDEO)).width).toBeGreaterThan(atRest.width + 50);
    });

    test('in the game’s own fullscreen the player is still the dialog’s video area, and the close button still takes a click', async ({
        page,
    }) => {
        const { reader } = await open(page);
        const { course } = reader;
        const inPage = await reader.boxOf(point(0));

        // The game's fullscreen is the viewer's: the course frame covers the screen.
        expect(await reader.clickAt('#mapaLinkFullScreen-0')).toBe('course');
        await expect.poll(() => course.evaluate(() => document.fullscreenElement?.id)).toBe('mapaGameContainer-0');
        await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('course');
        // The game lays the map out again for the screen, and its points with it.
        await expect.poll(async () => (await reader.boxOf(point(0))).x).not.toBeCloseTo(inPage.x, 0);

        await openPoint(reader, 0, 'The film');
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        await reader.expectPlayerOver(VIDEO, 1);
        // Nothing beside a fullscreen element is painted: the player is in the top layer, over the frame.
        expect(await page.evaluate(() => document.querySelector('.exe-media-clip')?.matches(':popover-open'))).toBe(
            true,
        );

        await closePoint(reader);
        await reader.expectNoPlayerShown();
        await expect.poll(() => commandsOf(player)).toContain('pauseVideo');
    });
});
