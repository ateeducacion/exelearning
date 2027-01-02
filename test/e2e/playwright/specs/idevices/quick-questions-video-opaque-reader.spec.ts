import { expect, test, type Frame, type Page } from '@playwright/test';

import {
    FILM,
    HOST_PLAY_CONTROL,
    INLINE_PLAYER_FRAME,
    openPackage,
    type OpenedPackage,
    type Target,
} from '../../helpers/opaque-reader';
import {
    BESIDE_NOTE,
    callsOf,
    commandsOf,
    installProvider,
    loadsOf,
    playerOf,
    report,
    scriptedPlayerFrame,
    type ProviderHarness,
} from '../../helpers/scripted-video-provider';

/**
 * The VideoQuExt game (quick-questions-video) of an exported package, in the isolated viewer.
 *
 * The game plays one YouTube video and stops it at the second of each question. The course
 * page is sandboxed and has no origin, so the viewer page mounts the player and puts it over
 * the game's own video area. The game keeps a see-through layer over that area so that the
 * learner cannot reach the provider's controls, hides the area for a stretch that is only
 * heard and at the end of the game, and reads the clock once a second.
 *
 * The package is exported from a fixture and shown by the released reader and bundles
 * (helpers/opaque-reader.ts). The provider is scripted: the test moves the clock.
 */
const FIXTURE = 'game-vquext-walk';
const VIDEO = '#vquextVideo-0';

/** The stops of the fixture: the video runs from second 10 to second 40. */
const SEEN_AND_HEARD = { second: 15, question: 'What kind of film is this?', right: '#vquextOption1-0' };
const ONLY_HEARD = { second: 20, question: 'What did you hear?', right: '#vquextOption1-0' };
const END = 40;

/** The game reads the clock once a second, and shows a solution for three before it goes on. */
const NEXT_STRETCH = { timeout: 20000 };

/**
 * A real mouse click at the centre of a course element, and who took it. The element is
 * brought into the frame at once first: an exported page scrolls smoothly, and a click aimed
 * while it is still moving lands where the element was.
 */
async function press(reader: OpenedPackage, selector: string): Promise<Target> {
    await reader.course
        .locator(selector)
        .evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    return reader.clickAt(selector);
}

/** Open the package and start the game with a real click on its own link. */
async function start(page: Page): Promise<{ reader: OpenedPackage; player: Frame; provider: ProviderHarness }> {
    const provider = await installProvider(page, { autoplay: true });
    const reader = await openPackage(page, FIXTURE);
    // The link appears when the game's player says it is ready.
    await expect(reader.course.locator('#vquextStartGame-0')).toBeVisible();
    expect(await press(reader, '#vquextStartGame-0')).toBe('course');
    return { reader, provider, player: await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME) };
}

/** Play up to a stop: the game shows its question at the next reading of the clock. */
async function playTo(course: Frame, player: Frame, stop: { second: number; question: string }): Promise<void> {
    await report(player, { currentTime: stop.second + 0.2, duration: 600, playerState: 1 });
    await expect(course.locator('#vquextQuestion-0')).toHaveText(stop.question);
}

test.describe('Isolated viewer — the VideoQuExt game', () => {
    test('plays in its own video area under the protector, hides a stretch that is only heard, and ends', async ({
        page,
    }) => {
        // Three stretches of a game that shows each solution for three seconds.
        test.slow();
        const provider = await installProvider(page, { autoplay: true });
        const reader = await openPackage(page, FIXTURE);
        const { course } = reader;
        const hits = course.locator('#vquextPHits-0');

        // Before the game starts its video area is hidden: the viewer has no player, and
        // nothing has been asked of the provider.
        await expect(course.locator('#vquextStartGame-0')).toBeVisible();
        await expect(course.locator(VIDEO)).toBeHidden();
        await expect(reader.player).toHaveCount(0);
        expect(provider.providerRequests).toEqual([]);

        // Started, the video opens in that area, from the first second of the game and
        // without the provider's controls, which the game asks not to have.
        expect(await press(reader, '#vquextStartGame-0')).toBe('course');
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(await playerOf(player)).toMatchObject({ videoId: FILM, start: '10', autoplay: '1', controls: '0' });
        await reader.expectPlayerOver(VIDEO, 1);
        await expect(course.locator(VIDEO)).toBeEmpty();
        await expect(course.getByText(BESIDE_NOTE)).toHaveCount(0);
        await expect(page.locator('.exe-media-float, .exe-media-panel__bar')).toHaveCount(0);

        // The game keeps its see-through protector over the video. The video shows under it,
        // and a press on it is the course's, not the provider's.
        await expect(course.locator('#vquextProtector-0')).toBeVisible();
        await expect.poll(reader.playerBox).toMatchObject({ hidden: false, through: true });
        await course.evaluate(() => {
            const pressed: string[] = [];
            (window as any).__pressed = pressed;
            document.addEventListener('click', event => pressed.push((event.target as Element).id), true);
        });
        expect(await press(reader, VIDEO)).toBe('course');
        await expect.poll(() => course.evaluate(() => (window as any).__pressed)).toEqual(['vquextProtector-0']);

        // At its second the game stops the video and asks. A real click on the right answer scores.
        await playTo(course, player, SEEN_AND_HEARD);
        await expect.poll(() => commandsOf(player)).toContain('pauseVideo');
        await reader.expectPlayerOver(VIDEO, 1);
        expect(await press(reader, SEEN_AND_HEARD.right)).toBe('course');
        await expect(hits).toHaveText('1');

        // The next stretch is only heard: the game hides its video area and shows its cover.
        // The viewer keeps the player and shows nothing of it, and the video goes on.
        await expect(course.locator(VIDEO)).toBeHidden(NEXT_STRETCH);
        await expect(course.locator('#vquextCover-0')).toBeVisible();
        await reader.expectNoPlayerShown();
        await expect(reader.player).toHaveCount(1);
        await expect
            .poll(async () => {
                const commands = await commandsOf(player);
                return commands.lastIndexOf('playVideo') > commands.lastIndexOf('pauseVideo');
            })
            .toBe(true);
        expect((await playerOf(player)).muted).toBe(false);

        // Time goes on with nothing to see: the game reaches its next stop and asks.
        await playTo(course, player, ONLY_HEARD);
        await reader.expectNoPlayerShown();
        expect(await press(reader, ONLY_HEARD.right)).toBe('course');
        await expect(hits).toHaveText('2');

        // The last stretch is only seen: the video area is back, the player over it, muted.
        await expect(course.locator(VIDEO)).toBeVisible(NEXT_STRETCH);
        await reader.expectPlayerOver(VIDEO, 1);
        await expect.poll(async () => (await playerOf(player)).muted).toBe(true);

        // At the last second of the video the game is over: its results take the place of
        // the video, and the viewer shows no player.
        await report(player, { currentTime: END, duration: 600, playerState: 1 });
        await expect(course.locator('#vquextGamerOver-0')).toBeVisible();
        await expect(course.locator('#vquextOverHits-0')).toContainText('2');
        await expect(course.locator(VIDEO)).toBeHidden();
        await reader.expectNoPlayerShown();

        // A new game plays in the player that is mounted: the video is loaded into it.
        await expect(course.locator('#vquextStartGame-0')).toBeVisible();
        expect(await press(reader, '#vquextStartGame-0')).toBe('course');
        await reader.expectPlayerOver(VIDEO, 1);
        await expect.poll(() => loadsOf(player)).toEqual([[FILM, 10]]);
        await expect(page.locator(INLINE_PLAYER_FRAME)).toHaveCount(1);
        expect(provider.playerLoads).toHaveLength(1);
    });

    test('the player follows the video area, is hidden when the game is minimised, and is gone on another page', async ({
        page,
    }) => {
        const { reader, player, provider } = await start(page);
        const { course } = reader;
        const scrollTo = (top: number) => course.evaluate(to => window.scrollTo({ top: to, behavior: 'instant' }), top);
        await scrollTo(0);
        await reader.expectPlayerOver(VIDEO, 1);
        const atRest = await reader.boxOf(VIDEO);

        // Scrolled, the video area is higher in the frame, and so is the player. (The video
        // area is waited for, and then the player over it.)
        await scrollTo(120);
        await expect.poll(async () => (await reader.boxOf(VIDEO)).y).toBeCloseTo(atRest.y - 120, 0);
        await reader.expectPlayerOver(VIDEO, 1);

        // The menu closes and the page takes its room: the video area grows, and the player with it.
        await course.locator('#siteNavToggler').click();
        await expect(course.locator('body')).toHaveClass(/siteNav-off/);
        await expect.poll(async () => (await reader.boxOf(VIDEO)).width).toBeGreaterThan(atRest.width + 50);
        await reader.expectPlayerOver(VIDEO, 1);

        // The game's own pause control stops the video, and starts it again.
        expect(await press(reader, '#vquextPauseVideo-0')).toBe('course');
        await expect.poll(() => commandsOf(player)).toContain('pauseVideo');
        expect(await press(reader, '#vquextPauseVideo-0')).toBe('course');
        await expect.poll(async () => (await commandsOf(player)).at(-1)).toBe('playVideo');
        // Its reload control takes the video back to the start of the stretch.
        expect(await press(reader, '#vquextReeload-0')).toBe('course');
        const seeks = async () => (await callsOf(player)).filter(call => call.name === 'seekTo');
        await expect.poll(async () => (await seeks()).map(call => call.args[0])).toEqual([11]);

        // Minimised, the game shows no video, and the viewer none either. Maximised, it is back.
        expect(await press(reader, '#vquextLinkMinimize-0')).toBe('course');
        await expect(course.locator('#vquextGameContainer-0')).toBeHidden();
        await reader.expectNoPlayerShown();
        await expect(reader.player).toHaveCount(1);
        expect(await press(reader, '#vquextLinkMaximize-0')).toBe('course');
        await expect(course.locator(VIDEO)).toBeVisible();
        await reader.expectPlayerOver(VIDEO, 1);
        expect(provider.playerLoads).toHaveLength(1);

        // Another page of the package has no video, and the viewer no player.
        await course.locator('#siteNavToggler').click();
        await course.locator('#siteNav').getByRole('link', { name: 'Second page' }).click();
        await expect(course.locator('main')).toContainText('A page with no video.');
        await expect(reader.player).toHaveCount(0);
        await expect(page.locator('.exe-media-clip, .exe-media-float')).toHaveCount(0);
    });

    test('in the fullscreen of the game the player is over the video area, and an answer still scores', async ({
        page,
    }) => {
        const { reader, player } = await start(page);
        const { course } = reader;
        await reader.expectPlayerOver(VIDEO, 1);
        const windowed = await reader.boxOf(VIDEO);

        // The game puts itself in fullscreen, and the browser the course frame with it.
        expect(await press(reader, '#vquextLinkFullScreen-0')).toBe('course');
        await expect.poll(() => course.evaluate(() => document.fullscreenElement?.id)).toBe('vquextGameContainer-0');
        await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('course');

        // The video area is larger there, and the player is over it: in the top layer, which
        // is all a browser paints beside a fullscreen element.
        await expect.poll(async () => (await reader.boxOf(VIDEO)).width).toBeGreaterThan(windowed.width + 50);
        await reader.expectPlayerOver(VIDEO, 1);
        const inTopLayer = () => page.locator('.exe-media-clip').evaluate(clip => clip.matches(':popover-open'));
        expect(await inTopLayer()).toBe(true);
        // The pointer over the video is the course's there as well.
        expect(await reader.targetAt(VIDEO)).toBe('course');

        // The question is asked and answered there, with a real click on the answer.
        await playTo(course, player, SEEN_AND_HEARD);
        await reader.expectPlayerOver(VIDEO, 1);
        expect(await press(reader, SEEN_AND_HEARD.right)).toBe('course');
        await expect(course.locator('#vquextPHits-0')).toHaveText('1');

        // Out of fullscreen, the player is back over the video area in the page.
        expect(await press(reader, '#vquextLinkFullScreen-0')).toBe('course');
        await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
        await expect.poll(async () => (await reader.boxOf(VIDEO)).width).toBeCloseTo(windowed.width, 0);
        await reader.expectPlayerOver(VIDEO, 1);
        expect(await inTopLayer()).toBe(false);
    });

    test('a video the browser will not start is started with the Play control of the viewer, out of fullscreen', async ({
        page,
    }) => {
        // The provider says nothing of its own accord, as where a browser refuses to start a
        // video that only a script asked for.
        await installProvider(page);
        const reader = await openPackage(page, FIXTURE);
        const { course } = reader;
        await expect(course.locator('#vquextStartGame-0')).toBeVisible();

        // The game is started in its own fullscreen.
        expect(await press(reader, '#vquextLinkFullScreen-0')).toBe('course');
        await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('course');
        expect(await press(reader, '#vquextStartGame-0')).toBe('course');
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);

        // Left without an answer, the viewer offers its own Play control. Nothing over a
        // fullscreen frame can be pressed, so fullscreen is left for it.
        await expect(page.locator(HOST_PLAY_CONTROL)).toBeVisible();
        await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
        await expect.poll(() => course.evaluate(() => document.fullscreenElement)).toBeNull();

        // The control is in the middle of the video, over the game's protector, and takes
        // a real click, which starts the video.
        await reader.expectPlayerOver(VIDEO, 1);
        expect(await commandsOf(player)).not.toContain('playVideo');
        expect(await press(reader, VIDEO)).toBe('play-control');
        await expect.poll(() => commandsOf(player)).toContain('playVideo');
        await expect(page.locator(HOST_PLAY_CONTROL)).toBeHidden();
        expect(await reader.targetAt(VIDEO)).toBe('course');

        // The game goes on from there.
        await playTo(course, player, SEEN_AND_HEARD);
        expect(await press(reader, SEEN_AND_HEARD.right)).toBe('course');
        await expect(course.locator('#vquextPHits-0')).toHaveText('1');
    });
});
