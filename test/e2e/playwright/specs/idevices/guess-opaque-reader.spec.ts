import { expect, test, type Frame, type Page } from '@playwright/test';

import {
    DEMO,
    FILM,
    INLINE_PLAYER_FRAME,
    openPackage,
    type OpenedPackage,
    type Target,
} from '../../helpers/opaque-reader';
import {
    BESIDE_NOTE,
    commandsOf,
    installProvider,
    loadsOf,
    playerOf,
    report,
    scriptedPlayerFrame,
    type ProviderHarness,
} from '../../helpers/scripted-video-provider';

/**
 * The Adivina game (guess) of an exported package, in the isolated viewer.
 *
 * Each word of the game may come with a clip of a YouTube video, which the game loads into
 * one player as the words go by. The course page is sandboxed and has no origin, so the
 * viewer page mounts the player and puts it over the game's own video area: shown with it,
 * hidden for a clip that is only heard, and gone for a word that has no video.
 *
 * The package is exported from a fixture and shown by the released reader and bundles
 * (helpers/opaque-reader.ts). The provider is scripted: the test moves the clock.
 */
const FIXTURE = 'game-adivina-walk';
const VIDEO = '#adivinaVideo-0';

/** The words of the fixture, in order, by the clue the game shows for each. */
const FILM_CLIP = 'A young rabbit, as in the title of this film';
const IN_WORDS = 'Sixty seconds';
const DEMO_CLIP = 'What is this second clip about?';
const ONLY_HEARD = 'What do you hear in this clip?';

/** The game shows the solution of a word for three seconds before it goes on to the next. */
const SOLUTION_SHOWN = { timeout: 15000 };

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
    await expect(reader.course.locator('#adivinaStartGame-0')).toBeVisible();
    expect(await press(reader, '#adivinaStartGame-0')).toBe('course');
    return { reader, provider, player: await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME) };
}

/** Write the word and send it with real clicks on the game's own field and Reply control. */
async function reply(reader: OpenedPackage, word: string): Promise<void> {
    expect(await press(reader, '#adivinaEdAnswer-0')).toBe('course');
    await reader.page.keyboard.type(word);
    await expect(reader.course.locator('#adivinaEdAnswer-0')).toHaveValue(word);
    expect(await press(reader, '#adivinaBtnReply-0')).toBe('course');
}

test.describe('Isolated viewer — the Adivina game', () => {
    test('plays each clip in its own video area, and shows no player for a word without video or a clip only heard', async ({
        page,
    }) => {
        const provider = await installProvider(page, { autoplay: true });
        const reader = await openPackage(page, FIXTURE);
        const { course } = reader;
        const clue = course.locator('#adivinaDefinition-0');
        /** The second the game's own player says the video is at. */
        const clock = () => course.evaluate(() => (window as any).$guess.options[0].player.getCurrentTime());

        // Before the game starts its video area is hidden: the viewer has no player, and
        // nothing has been asked of the provider.
        await expect(course.locator('#adivinaStartGame-0')).toBeVisible();
        await expect(course.locator(VIDEO)).toBeHidden();
        await expect(reader.player).toHaveCount(0);
        expect(provider.providerRequests).toEqual([]);

        // Started, the clip of the first word opens in that area, from its first second and
        // without the provider's controls, which the game asks not to have.
        expect(await press(reader, '#adivinaStartGame-0')).toBe('course');
        await expect(clue).toHaveText(FILM_CLIP);
        const first = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(await playerOf(first)).toMatchObject({ videoId: FILM, start: '10', autoplay: '1', controls: '0' });
        await reader.expectPlayerOver(VIDEO, 1);
        await expect(course.locator(VIDEO)).toBeEmpty();
        await expect(course.getByText(BESIDE_NOTE)).toHaveCount(0);
        await expect(page.locator('.exe-media-float, .exe-media-panel__bar')).toHaveCount(0);

        // This game lays nothing over its video: the pointer there is the provider's, as in
        // an ordinary page.
        await expect(course.locator('#adivinaProtector-0')).toBeHidden();
        await expect.poll(reader.playerBox).toMatchObject({ hidden: false, through: false });
        expect(await reader.targetAt(VIDEO)).toBe('player');

        // The clip runs to its last second, and the game's player stops it there.
        await report(first, { currentTime: 15, duration: 600, playerState: 1 });
        await expect.poll(clock).toBe(15);
        expect(await commandsOf(first)).not.toContain('pauseVideo');
        await report(first, { currentTime: 20.2, duration: 600 });
        await expect.poll(() => commandsOf(first)).toContain('pauseVideo');
        await reader.expectPlayerOver(VIDEO, 1);

        // The word, written and sent with real clicks, scores.
        await reply(reader, 'Bunny');
        await expect(course.locator('#adivinaPHits-0')).toHaveText('1');

        // The next word has no video: the game shows its cover, and the viewer has no player.
        await expect(clue).toHaveText(IN_WORDS, SOLUTION_SHOWN);
        await expect(course.locator(VIDEO)).toBeHidden();
        await expect(course.locator('#adivinaCover-0')).toBeVisible();
        await expect(reader.player).toHaveCount(0);

        // The word after it has a clip of another video, which plays in the video area again.
        expect(await press(reader, '#adivinaBtnMoveOn-0')).toBe('course');
        await expect(clue).toHaveText(DEMO_CLIP);
        const second = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(await playerOf(second)).toMatchObject({ videoId: DEMO, start: '30', controls: '0' });
        await reader.expectPlayerOver(VIDEO, 1);
        expect(provider.playerLoads).toHaveLength(2);

        // The last clip is only heard. It is loaded into the player that is mounted, which
        // the viewer keeps and shows nothing of, over the game's cover.
        expect(await press(reader, '#adivinaBtnMoveOn-0')).toBe('course');
        await expect(clue).toHaveText(ONLY_HEARD);
        await expect(course.locator(VIDEO)).toBeHidden();
        await expect(course.locator('#adivinaCover-0')).toBeVisible();
        await expect.poll(() => loadsOf(second)).toEqual([[FILM, 12]]);
        await reader.expectNoPlayerShown();
        await expect(page.locator(INLINE_PLAYER_FRAME)).toHaveCount(1);
        expect(provider.playerLoads).toHaveLength(2);
        // Nothing after the load stops it or takes its sound away.
        const commands = await commandsOf(second);
        expect(commands.slice(commands.lastIndexOf('loadVideoById'))).not.toContain('pauseVideo');
        expect(await playerOf(second)).toMatchObject({ videoId: FILM, muted: false });

        // Time goes on with nothing to see, and the game's player reads it.
        await report(second, { currentTime: 14, duration: 600, playerState: 1 });
        await expect.poll(clock).toBe(14);
        await report(second, { currentTime: 17, duration: 600 });
        await expect.poll(clock).toBe(17);
        await reader.expectNoPlayerShown();

        // After the last word the game is over: its results are where the video was, and the
        // viewer has no player.
        expect(await press(reader, '#adivinaBtnMoveOn-0')).toBe('course');
        await expect(course.locator('#adivinaGamerOver-0')).toBeVisible();
        await expect(course.locator('#adivinaOverHits-0')).toContainText('1');
        await expect(course.locator(VIDEO)).toBeHidden();
        await expect(reader.player).toHaveCount(0);
    });

    test('the player follows the video area, is hidden when the game is minimised, and is gone on another page', async ({
        page,
    }) => {
        const { reader, provider } = await start(page);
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

        // Minimised, the game shows no video: the viewer keeps the player and shows nothing
        // of it. Maximised, it is back over the video area.
        expect(await press(reader, '#adivinaLinkMinimize-0')).toBe('course');
        await expect(course.locator('#adivinaGameContainer-0')).toBeHidden();
        await reader.expectNoPlayerShown();
        await expect(reader.player).toHaveCount(1);
        expect(await press(reader, '#adivinaLinkMaximize-0')).toBe('course');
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

    test('in the fullscreen of the game the player is over the video area, and a reply still scores', async ({
        page,
    }) => {
        const { reader } = await start(page);
        const { course } = reader;
        await reader.expectPlayerOver(VIDEO, 1);
        const windowed = await reader.boxOf(VIDEO);

        // The game puts itself in fullscreen, and the browser the course frame with it.
        expect(await press(reader, '#adivinaLinkFullScreen-0')).toBe('course');
        await expect.poll(() => course.evaluate(() => document.fullscreenElement?.id)).toBe('adivinaGameContainer-0');
        await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('course');

        // The video area is larger there, and the player is over it: in the top layer, which
        // is all a browser paints beside a fullscreen element.
        await expect.poll(async () => (await reader.boxOf(VIDEO)).width).toBeGreaterThan(windowed.width + 50);
        await reader.expectPlayerOver(VIDEO, 1);
        const inTopLayer = () => page.locator('.exe-media-clip').evaluate(clip => clip.matches(':popover-open'));
        expect(await inTopLayer()).toBe(true);

        // The word is written and sent there, with real clicks on the field and on Reply.
        await reply(reader, 'Bunny');
        await expect(course.locator('#adivinaPHits-0')).toHaveText('1');
        await reader.expectPlayerOver(VIDEO, 1);

        // Out of fullscreen, the player is back over the video area in the page.
        expect(await press(reader, '#adivinaLinkFullScreen-0')).toBe('course');
        await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
        await expect.poll(async () => (await reader.boxOf(VIDEO)).width).toBeCloseTo(windowed.width, 0);
        await reader.expectPlayerOver(VIDEO, 1);
        expect(await inTopLayer()).toBe(false);
    });
});
