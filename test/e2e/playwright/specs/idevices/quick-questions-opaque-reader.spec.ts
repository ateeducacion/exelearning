import { expect, test, type Frame, type Page } from '@playwright/test';

import { DEMO, FILM, INLINE_PLAYER_FRAME, openPackage, type OpenedPackage } from '../../helpers/opaque-reader';
import {
    BESIDE_NOTE,
    callsOf,
    commandsOf,
    installProvider,
    loadsOf,
    playerOf,
    type ProviderHarness,
    report,
    scriptedPlayerFrame,
} from '../../helpers/scripted-video-provider';

/**
 * The QuExt game (quick-questions) of an exported package, in the isolated viewer.
 *
 * The course page is sandboxed and has no origin, so YouTube's player cannot run in it. The
 * viewer page mounts the player instead and puts it over the game's own video area: shown
 * when the game shows a clip, hidden when it hides it, under the see-through layer the game
 * keeps over its video. The game's script runs as exported, with its questions and its score.
 *
 * The package is exported from a fixture and shown by the released reader and bundles
 * (helpers/opaque-reader.ts). The provider is scripted: the test is the clock.
 *
 * The fixture asks, in this order: a clip of the film (seconds 10 to 20), a question in
 * words, a clip of the demo (30 to 40) and a clip of the film that is only heard (12 to 22).
 * The first option is right for every clip and the second for the question in words. The
 * game shows the solution for three seconds before the next question.
 */
const FIXTURE = 'game-quext-walk';
/** Tall enough for the whole game: no click has to scroll the page first. */
const FRAME = { height: 900 };

const VIDEO = '#quextVideo-0';
const PROTECTOR = '#quextProtector-0';
const QUESTION = '#quextQuestion-0';
const HITS = '#quextPHits-0';
const INTRO = '#quextVideoIntro-0';
const INTRO_DIALOG = '#quextVideoIntroDiv-0';
const INTRO_CLOSE = '#quextVideoIntroClose-0';

/** A real mouse click on a control of the game, which the course must be the one to take. */
async function press(reader: OpenedPackage, selector: string): Promise<void> {
    await expect(reader.course.locator(selector)).toBeVisible();
    expect(await reader.clickAt(selector), `who takes a click on ${selector}`).toBe('course');
}

/** The second the game reads from its player. */
const clock = (course: Frame) =>
    course.evaluate(() => (window as any).$quickquestions.options[0].player.getCurrentTime());

/** Open the package and start the game with a real click on its own link. */
async function start(page: Page): Promise<{ reader: OpenedPackage; player: Frame; provider: ProviderHarness }> {
    // The provider answers as it does in a browser that lets a video start: a host left
    // without an answer offers its own Play control over the video.
    const provider = await installProvider(page, { autoplay: true });
    const reader = await openPackage(page, FIXTURE, FRAME);
    await press(reader, '#quextStartGame-0');
    return { reader, player: await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME), provider };
}

test.describe('Isolated viewer — the QuExt game', () => {
    test('the first clip plays in the video area, under the layer that keeps the learner off it', async ({ page }) => {
        const provider = await installProvider(page, { autoplay: true });
        const reader = await openPackage(page, FIXTURE, FRAME);
        const { course } = reader;
        await expect(page.locator('#course')).not.toHaveAttribute('sandbox', /allow-same-origin/);

        // Before the game starts it shows its cover. Its video area has no box, the viewer
        // shows no player, and nothing has been asked of the provider.
        await expect(course.locator('#quextStartGame-0')).toBeVisible();
        await expect(course.locator('#quextCover-0')).toBeVisible();
        await expect(course.locator(VIDEO)).toBeHidden();
        await expect(reader.player).toHaveCount(0);
        expect(provider.providerRequests).toEqual([]);

        await press(reader, '#quextStartGame-0');
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        // The clip of the first question, from its first second, with no controls of the
        // provider's: the game asks for none.
        expect(await playerOf(player)).toMatchObject({ videoId: FILM, start: '10', autoplay: '1', controls: '0' });

        // The viewer's player is the video area: same place, same size, and nothing written in it.
        await expect(course.locator(QUESTION)).toHaveText('What kind of film is this?');
        await reader.expectPlayerOver(VIDEO, 1);
        await expect(course.locator(VIDEO)).toBeEmpty();
        await expect(course.getByText(BESIDE_NOTE)).toHaveCount(0);
        await expect(page.locator('.exe-media-float, .exe-media-panel__bar')).toHaveCount(0);

        // The game keeps a see-through layer over its video. The video shows under it, and a
        // press on the video is the layer's, not the provider's.
        await expect(course.locator(PROTECTOR)).toBeVisible();
        await expect.poll(() => reader.playerBox()).toMatchObject({ hidden: false, through: true });
        await course
            .locator(PROTECTOR)
            .evaluate(layer => layer.addEventListener('click', () => layer.setAttribute('data-pressed', '')));
        expect(await reader.clickAt(VIDEO)).toBe('course');
        await expect(course.locator(PROTECTOR)).toHaveAttribute('data-pressed', '');
        expect(await commandsOf(player)).toEqual([]);

        // A real click on the right answer reaches the game, which counts it.
        await press(reader, '#quextOption1-0');
        await expect(course.locator(HITS)).toHaveText('1');
        await expect(course.locator('#quextPErrors-0')).toHaveText('0');
        expect(provider.playerLoads).toHaveLength(1);
    });

    test('every clip is loaded into the one player, which is hidden whenever the game shows no video', async ({
        page,
    }) => {
        const { reader, player, provider } = await start(page);
        const { course } = reader;
        await reader.expectPlayerOver(VIDEO, 1);
        await press(reader, '#quextOption1-0');
        await expect(course.locator(HITS)).toHaveText('1');

        // A question in words: the game hides its video and pauses it, and the viewer shows none.
        await expect(course.locator(QUESTION)).toHaveText('How many seconds are there in a minute?');
        await expect(course.locator(VIDEO)).toBeHidden();
        await reader.expectNoPlayerShown();
        await expect.poll(() => commandsOf(player)).toContain('pauseVideo');
        await press(reader, '#quextOption2-0');
        await expect(course.locator(HITS)).toHaveText('2');

        // The next clip is loaded into the player that is there, which is shown again.
        await expect(course.locator(QUESTION)).toHaveText('What is this second clip about?');
        await expect.poll(() => callsOf(player)).toContainEqual({ name: 'loadVideoById', args: [DEMO, 30] });
        expect((await playerOf(player)).videoId).toBe(DEMO);
        await reader.expectPlayerOver(VIDEO, 1);
        await expect.poll(() => reader.playerBox()).toMatchObject({ hidden: false, through: true });
        await press(reader, '#quextOption1-0');
        await expect(course.locator(HITS)).toHaveText('3');

        // A clip that is only heard: the game shows its cover over the video area. The
        // player is hidden and goes on playing, and the game goes on reading its clock.
        await expect(course.locator(QUESTION)).toHaveText('What do you hear in this clip?');
        await expect.poll(() => callsOf(player)).toContainEqual({ name: 'loadVideoById', args: [FILM, 12] });
        await expect(course.locator('#quextCover-0')).toBeVisible();
        await expect(course.locator(VIDEO)).toBeHidden();
        await reader.expectNoPlayerShown();
        await expect(reader.player).toHaveCount(1);
        for (const second of [14, 16]) {
            await report(player, { currentTime: second, duration: 600, playerState: 1 });
            await expect.poll(() => clock(course)).toBe(second);
        }
        expect((await commandsOf(player)).at(-1)).toBe('loadVideoById');

        // One provider frame served the three clips.
        expect(player.isDetached()).toBe(false);
        expect(provider.playerLoads).toHaveLength(1);

        // The last answer ends the game. It shows its score where the video was, and the
        // viewer has no player left.
        await press(reader, '#quextOption1-0');
        await expect(course.locator(HITS)).toHaveText('4');
        await expect(course.locator('#quextGamerOver-0')).toBeVisible();
        await reader.expectNoPlayerShown();
        await expect(page.locator(INLINE_PLAYER_FRAME)).toHaveCount(0);
        await expect(course.getByText(BESIDE_NOTE)).toHaveCount(0);
        expect(provider.playerLoads).toHaveLength(1);
    });

    test('a clip asked for while the player is still loading is the one it plays when it has loaded', async ({
        page,
    }) => {
        const provider = await installProvider(page, { autoplay: true });
        // A slow connection: the player page is kept back until the test lets it through.
        // Registered after the scripted provider, so asked first; let through, that one answers.
        let arrive = () => {};
        const slow = new Promise<void>(done => {
            arrive = done;
        });
        await page.route('https://www.youtube-nocookie.com/embed/**', async route => {
            await slow;
            await route.fallback();
        });
        const reader = await openPackage(page, FIXTURE, FRAME);
        const { course } = reader;

        // The game asks its first question over a player that is mounted and has nothing in it yet.
        await press(reader, '#quextStartGame-0');
        await expect(course.locator(QUESTION)).toHaveText('What kind of film is this?');
        await expect(page.locator(INLINE_PLAYER_FRAME)).toHaveCount(1);

        // The learner answers it, and the question in words after it, before the player has
        // loaded. The game is then at its next clip, which it asks the same player for.
        await press(reader, '#quextOption1-0');
        await expect(course.locator(HITS)).toHaveText('1');
        await expect(course.locator(QUESTION)).toHaveText('How many seconds are there in a minute?');
        await press(reader, '#quextOption2-0');
        await expect(course.locator(HITS)).toHaveText('2');
        await expect(course.locator(QUESTION)).toHaveText('What is this second clip about?');
        expect(provider.playerLoads).toEqual([]);

        // The page arrives with the clip of the first question in its address. A player that
        // is not listening yet loses what it is sent, so the clip asked for meanwhile is kept
        // and loaded when it is ready: or the first question's clip plays under the third.
        arrive();
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(await playerOf(player)).toMatchObject({ url: expect.stringContaining(`/embed/${FILM}?`), start: '10' });
        await expect.poll(() => loadsOf(player)).toEqual([[DEMO, 30]]);
        expect((await playerOf(player)).videoId).toBe(DEMO);
        await reader.expectPlayerOver(VIDEO, 1);
        await expect.poll(() => reader.playerBox()).toMatchObject({ hidden: false, through: true });
        expect(provider.playerLoads).toHaveLength(1);
    });

    test('the intro video fills its dialog, and the close button over it takes the click', async ({ page }) => {
        const provider = await installProvider(page, { autoplay: true });
        const reader = await openPackage(page, FIXTURE, FRAME);
        const { course } = reader;
        await expect(course.locator(INTRO_DIALOG)).toBeHidden();

        await press(reader, '#quextLinkVideoIntroShow-0');
        const intro = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        // The intro video from its first second, with the provider's controls: the game asks for them.
        expect(await playerOf(intro)).toMatchObject({ videoId: DEMO, start: '5', autoplay: '1', controls: null });

        // The player is the video of the dialog, which is all of the dialog and all of the game.
        await reader.expectPlayerOver(INTRO, 1);
        await reader.expectPlayerOver(INTRO_DIALOG, 1);
        await reader.expectPlayerOver('#quextGameContainer-0', 1);
        // Nothing of the game keeps the learner off this one: a press on it is the provider's.
        expect(await reader.targetAt(INTRO)).toBe('player');

        // The dialog paints its close button over the video. It shows through the player and
        // takes a real click, which closes the dialog, pauses the video and hides the player.
        await expect.poll(() => reader.targetAt(INTRO_CLOSE)).toBe('course');
        await press(reader, INTRO_CLOSE);
        await expect(course.locator(INTRO_DIALOG)).toBeHidden();
        await reader.expectNoPlayerShown();
        await expect.poll(() => commandsOf(intro)).toContain('pauseVideo');

        // The game then starts as usual, with its own player over its own video area.
        await press(reader, '#quextStartGame-0');
        await reader.expectPlayerOver(VIDEO, 1);
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(await playerOf(player)).toMatchObject({ videoId: FILM, controls: '0' });
        expect(provider.playerLoads).toHaveLength(2);
    });

    test('the player follows the video area, is hidden while the game is minimised, and is gone on another page', async ({
        page,
    }) => {
        const { reader, player, provider } = await start(page);
        const { course } = reader;
        await reader.expectPlayerOver(VIDEO, 1);
        const atRest = await reader.boxOf(VIDEO);

        // Scrolled, the video area is higher in the frame, and so is the player. (A theme may
        // scroll smoothly: the video area is waited for, and then the player over it.)
        await course.evaluate(() => window.scrollTo({ top: 120, behavior: 'instant' }));
        await expect.poll(async () => (await reader.boxOf(VIDEO)).y).toBeCloseTo(atRest.y - 120, 0);
        await reader.expectPlayerOver(VIDEO, 1);

        // The menu closes and the page takes its room: the video area moves across and grows,
        // and the player with it.
        await course.locator('#siteNavToggler').click();
        await expect(course.locator('body')).toHaveClass(/siteNav-off/);
        await expect.poll(async () => (await reader.boxOf(VIDEO)).x).toBeLessThan(atRest.x - 100);
        await reader.expectPlayerOver(VIDEO, 1);
        expect((await reader.boxOf(VIDEO)).width).toBeGreaterThan(atRest.width + 50);

        // Minimised, the game shows only its icon. The viewer shows no player, and the video
        // is not stopped: the game does not stop it either.
        await press(reader, '#quextLinkMinimize-0');
        await expect(course.locator('#quextGameContainer-0')).toBeHidden();
        await reader.expectNoPlayerShown();
        expect(await commandsOf(player)).toEqual([]);

        // Maximised again, the same player is back over the video area.
        await press(reader, '#quextLinkMaximize-0');
        await reader.expectPlayerOver(VIDEO, 1);
        expect(player.isDetached()).toBe(false);
        expect(provider.playerLoads).toHaveLength(1);

        // Another page of the package has no video, and the viewer no player.
        await course.locator('#siteNavToggler').click();
        await course.locator('#siteNav').getByRole('link', { name: 'Second page' }).click();
        await expect(course.locator('main')).toContainText('A page with no video.');
        await expect(reader.player).toHaveCount(0);
        await expect(page.locator('.exe-media-clip, .exe-media-float')).toHaveCount(0);
    });

    test('in the fullscreen of the game the player is still the video area, and an answer scores', async ({ page }) => {
        const { reader } = await start(page);
        const { course } = reader;
        await reader.expectPlayerOver(VIDEO, 1);
        const inPage = await reader.boxOf(VIDEO);

        // The game puts itself in fullscreen, and the course frame with it.
        await press(reader, '#quextLinkFullScreen-0');
        await expect.poll(() => course.evaluate(() => document.fullscreenElement?.id)).toBe('quextGameContainer-0');
        await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('course');

        // The video area is larger there, and the player is over it. Nothing beside a
        // fullscreen element is painted: the player is in the top layer, which is.
        await expect.poll(async () => (await reader.boxOf(VIDEO)).width).toBeGreaterThan(inPage.width + 100);
        await reader.expectPlayerOver(VIDEO, 1);
        await expect.poll(() => reader.playerBox()).toMatchObject({ hidden: false, through: true });
        expect(await page.locator('.exe-media-clip').evaluate(clip => clip.matches(':popover-open'))).toBe(true);

        // The game still takes the pointer, on its video as on its answers.
        expect(await reader.targetAt(VIDEO)).toBe('course');
        await press(reader, '#quextOption1-0');
        await expect(course.locator(HITS)).toHaveText('1');

        // Out of fullscreen the player is back over the video area of the page.
        await press(reader, '#quextLinkFullScreen-0');
        await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
        await expect.poll(async () => (await reader.boxOf(VIDEO)).width).toBeCloseTo(inPage.width, 0);
        await reader.expectPlayerOver(VIDEO, 1);
    });

    test('with two games on a page, the video plays in the game that asked for it', async ({ page }) => {
        const provider = await installProvider(page, { autoplay: true });
        const reader = await openPackage(page, FIXTURE, { ...FRAME, start: 'html/two-games.html' });
        const { course } = reader;
        // The second game, lower in the page. (Brought into the frame at once: a theme may scroll smoothly.)
        await course
            .locator('#quextGameContainer-1')
            .evaluate(game => game.scrollIntoView({ block: 'center', behavior: 'instant' }));

        await press(reader, '#quextStartGame-1');
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(await playerOf(player)).toMatchObject({ videoId: FILM, start: '10', controls: '0' });
        await reader.expectPlayerOver('#quextVideo-1', 1);
        await expect(course.locator(VIDEO)).toBeHidden();

        // Its answer is its own: the first game has not started.
        await press(reader, '#quextOption1-1');
        await expect(course.locator('#quextPHits-1')).toHaveText('1');
        await expect(course.locator(HITS)).toHaveText('0');
        await expect(course.locator('#quextStartGame-0')).toBeVisible();
        expect(provider.playerLoads).toHaveLength(1);
    });
});
