import { expect, test, type Frame, type Page } from '@playwright/test';

import { FILM, INLINE_PLAYER_FRAME, openPackage, type Box, type OpenedPackage } from '../../helpers/opaque-reader';
import {
    BESIDE_NOTE,
    commandsOf,
    installProvider,
    playerIsBuilt,
    playTo,
    report,
    scriptedPlayerFrame,
} from '../../helpers/scripted-video-provider';

/**
 * The Interactive Video iDevice of an exported package, in the isolated viewer.
 *
 * The course page is sandboxed and has no origin, so YouTube's player cannot run in it. The
 * viewer page mounts the player instead, and puts it over the iDevice's own video area: where
 * the video is in an ordinary page, moving with it, hidden when the iDevice hides it. The
 * iDevice's script runs as exported, with its cover, its slides, its questions and its score.
 *
 * The package is exported from a fixture and shown by the released reader and bundles
 * (helpers/opaque-reader.ts). The provider is scripted: the test moves the clock.
 */
const FIXTURE = 'interactive-video-pages';
/** The size the iDevice gives its video. */
const VIDEO_AREA = { width: 448, height: 356 };

/** The slides of the fixture this spec stops at, by their place in the list and their second. */
const NOTE_SLIDE = { index: 0, second: 3 };
const QUESTION_SLIDE = { index: 2, second: 9 };

/** Open the package and start the video with a real click on the iDevice's own link. */
async function start(page: Page): Promise<{ reader: OpenedPackage; player: Frame }> {
    const reader = await openPackage(page, FIXTURE);
    await playerIsBuilt(reader.course);
    expect(await reader.clickAt('#start-link')).toBe('course');
    return { reader, player: await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME) };
}

test.describe('Isolated viewer — the Interactive Video iDevice', () => {
    // The provider answers as it does in a browser that lets a video start: a host left without
    // an answer offers its own Play control over the video.
    test('plays in its own video area, moves with it when a slide opens, and asks its question', async ({ page }) => {
        const provider = await installProvider(page, { autoplay: true });
        const reader = await openPackage(page, FIXTURE);
        const { course } = reader;
        await expect(page.locator('#course')).not.toHaveAttribute('sandbox', /allow-same-origin/);

        // The cover and the Start link are the iDevice's own. No box stands for the video, the
        // viewer shows no player, and nothing has been asked of the provider.
        await expect(course.locator('#activity-cover-content h2')).toHaveText('Big Buck Bunny');
        await expect(course.locator('#start-link')).toHaveText('Start');
        await expect(course.locator('[data-exe-embed-facade]')).toHaveCount(0);
        await expect(reader.player).toHaveCount(0);
        expect(provider.providerRequests).toEqual([]);

        await playerIsBuilt(course);
        expect(await reader.clickAt('#start-link')).toBe('course');
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(player.url()).toMatch(new RegExp(`^https://www\\.youtube-nocookie\\.com/embed/${FILM}\\?`));
        expect(new URL(player.url()).searchParams.get('autoplay')).toBe('1');

        // The viewer's player is the video area: same place, same size, and nothing written in it.
        await expect(course.locator('#activity-cover')).toBeHidden();
        await reader.expectPlayerOver('#player');
        const besideCover = await reader.boxOf('#player');
        expect(besideCover).toMatchObject(VIDEO_AREA);
        await expect(course.locator('#player')).toBeEmpty();
        await expect(course.getByText(BESIDE_NOTE)).toHaveCount(0);
        // Nothing of the iDevice is over its video: a press on it is the provider's, as in an ordinary page.
        expect(await reader.targetAt('#player')).toBe('player');

        // A note opens beside the video at its second and pauses it. The video area moves over
        // to make room, and the player with it.
        await playTo(course, player, NOTE_SLIDE);
        await expect(course.locator('#activity-slide')).toContainText('The film stops here');
        await expect.poll(() => commandsOf(player)).toEqual(['pauseVideo']);
        await reader.expectPlayerOver('#player');
        const besideSlide = await reader.boxOf('#player');
        expect(besideSlide).toMatchObject(VIDEO_AREA);
        expect(besideSlide.x).toBeLessThan(besideCover.x - 100);

        // The question appears at its second and pauses the video again.
        await playTo(course, player, QUESTION_SLIDE);
        await expect(course.locator('#activity-slide')).toContainText('What kind of film is this?');
        await expect.poll(async () => (await commandsOf(player)).filter(name => name === 'pauseVideo')).toHaveLength(2);

        // A real click on an answer and on the check button reaches the iDevice, which marks it.
        expect(await reader.clickAt('#interactivevideosingleChoiceFormAnswer0')).toBe('course');
        await expect(course.locator('#interactivevideosingleChoiceFormAnswer0')).toBeChecked();
        expect(await reader.clickAt('#interactivevideosingleChoiceFormSubmit')).toBe('course');
        await expect(course.locator('#interactivevideosingleChoiceFormMessage')).toHaveText('Right!');
        await expect(course.locator('#activity-results')).toContainText('100%');

        // One player served all of it, and the video was never said to be somewhere else.
        await reader.expectPlayerOver('#player');
        expect(provider.playerLoads).toHaveLength(1);
        await expect(course.getByText(BESIDE_NOTE)).toHaveCount(0);
        await expect(page.locator('.exe-media-float, .exe-media-panel__bar')).toHaveCount(0);
    });

    test('the player follows the video area, is hidden with it, and is gone on another page', async ({ page }) => {
        const provider = await installProvider(page, { autoplay: true });
        const { reader, player } = await start(page);
        const { course } = reader;
        await report(player, { currentTime: 1, duration: 60, playerState: 1 });
        await reader.expectPlayerOver('#player');
        const atRest = await reader.boxOf('#player');

        // Scrolled, the video area is higher in the frame, and so is the player. (A theme may
        // scroll smoothly: the video area is waited for, and then the player over it.)
        await course.evaluate(() => window.scrollTo({ top: 120, behavior: 'instant' }));
        await expect.poll(async () => (await reader.boxOf('#player')).y).toBeCloseTo(atRest.y - 120, 0);
        await reader.expectPlayerOver('#player');

        // The menu closes and the page takes its room: the video area moves across, and the player with it.
        await course.locator('#siteNavToggler').click();
        await expect(course.locator('body')).toHaveClass(/siteNav-off/);
        await expect.poll(async () => (await reader.boxOf('#player')).x).toBeLessThan(atRest.x - 100);
        await reader.expectPlayerOver('#player');

        // Back at its cover the iDevice shows no video: the viewer shows none either, and stops it.
        await course.locator('#activity-results-toggler a').click();
        await course.locator('#activity-results').getByRole('link', { name: 'Cover' }).click();
        await expect(course.locator('#start-link')).toHaveText('Continue');
        await expect(course.locator('#player')).toBeHidden();
        await reader.expectNoPlayerShown();
        await expect.poll(() => commandsOf(player)).toContain('pauseVideo');

        // It comes back with the video area, in the same player.
        await course.locator('#start-link').click();
        await reader.expectPlayerOver('#player');
        expect(provider.playerLoads).toHaveLength(1);

        // Another page of the package has no video, and the viewer no player.
        await course.locator('#siteNavToggler').click();
        await course.locator('#siteNav').getByRole('link', { name: 'Second page' }).click();
        await expect(course.locator('main')).toContainText('A page with no video.');
        await expect(reader.player).toHaveCount(0);
        await expect(page.locator('.exe-media-clip, .exe-media-float')).toHaveCount(0);
    });

    test('the video area is where an ordinary page has it, beside the cover and beside a slide', async ({
        page,
        context,
    }) => {
        // The same export as an ordinary page, where the iDevice builds its own YouTube frame.
        const ordinary = await context.newPage();
        await installProvider(ordinary, { reference: true });
        const reference = await openPackage(ordinary, FIXTURE, { reference: true });
        await playerIsBuilt(reference.course);
        await reference.course.locator('#start-link').click();
        const frame = await scriptedPlayerFrame(reference.course, 'iframe#player');
        const expected = [await reference.boxOf('#player')];
        await playTo(reference.course, frame, NOTE_SLIDE);
        await expect(reference.course.locator('#activity-slide')).toContainText('The film stops here');
        await expect.poll(async () => (await reference.boxOf('#player')).x).toBeLessThan(expected[0].x - 100);
        expected.push(await reference.boxOf('#player'));
        await ordinary.close();

        await installProvider(page, { autoplay: true });
        const { reader, player } = await start(page);
        await reader.expectPlayerOver('#player');
        const found = [(await reader.playerBox()) as Box];
        await playTo(reader.course, player, NOTE_SLIDE);
        await expect(reader.course.locator('#activity-slide')).toContainText('The film stops here');
        await expect.poll(async () => Math.abs(((await reader.playerBox()) as Box).x - expected[1].x)).toBeLessThan(1);
        found.push((await reader.playerBox()) as Box);

        for (const [index, box] of expected.entries()) {
            for (const side of ['x', 'y', 'width', 'height'] as const) {
                expect(
                    found[index][side],
                    `${side} of the video ${index ? 'beside a slide' : 'beside the cover'}`,
                ).toBeCloseTo(box[side], 0);
            }
        }
    });
});
