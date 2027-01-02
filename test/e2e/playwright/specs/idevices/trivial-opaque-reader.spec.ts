import { expect, type Frame, type Page, test } from '@playwright/test';

import { DEMO, FILM, INLINE_PLAYER_FRAME, type OpenedPackage, openPackage } from '../../helpers/opaque-reader';
import {
    BESIDE_NOTE,
    callsOf,
    commandsOf,
    installProvider,
    type ProviderHarness,
    playerOf,
    report,
    scriptedPlayerFrame,
} from '../../helpers/scripted-video-provider';

/**
 * The Trivial iDevice of an exported package, in the isolated viewer.
 *
 * The game asks its questions in a panel that takes the board's place, and a question can
 * come with a YouTube clip. The course page is sandboxed and has no origin, so YouTube's
 * player cannot run in it. The viewer page mounts the player instead, and puts it over the
 * panel's video area: there while a clip is shown, not shown when the game shows its cover or
 * its board.
 *
 * The package is exported from a fixture and shown by the released reader and bundles
 * (helpers/opaque-reader.ts). The provider is scripted, and answers as it does in a browser
 * that lets a video start.
 *
 * The game puts nothing over its video, has no intro video, and minimises only from its board,
 * where no video shows.
 */
const FIXTURE = 'game-trivial-walk';

/**
 * The questions of the fixture, the same four in each of its two topics. The clips have the
 * same four answers, of which "An animated film" is the right one.
 */
const QUESTION = {
    /** A clip of the film, from second 10. */
    film: 'What kind of film is this?',
    /** No video. */
    words: 'How many seconds are there in a minute?',
    /** A clip of the demo, from second 30. */
    demo: 'What is this second clip about?',
    /** A clip of the film, from second 12, that is heard and not seen. */
    heard: 'What do you hear in this clip?',
};
const RIGHT = 'An animated film';
const WRONG = 'A news report';

const BOARD = '#trivialGameContainer-0';
const PANEL = '#trivialGameQuestion-0';
const VIDEO = '#trivialVideo-0';
const COVER = '#trivialCover-0';
const DICE = '#trivialClickDado-0 .trivial-ManoDado';
const SQUARE = '#trivialTablero-0 .trivial-CasillaDestino:visible';
const POINTS = '#trivialJugadores-0 .trivialj0 .trivial-Puntos';

/** Open the package. The game offers its Start button once it has its player. */
async function open(page: Page): Promise<{ provider: ProviderHarness; reader: OpenedPackage }> {
    const provider = await installProvider(page, { autoplay: true });
    const reader = await openPackage(page, FIXTURE);
    await expect(reader.course.locator('#trivialStartGame-0')).toBeVisible();
    return { provider, reader };
}

/** Start a game for one player, with a real click on the game's own button. */
async function begin(reader: OpenedPackage): Promise<void> {
    await reader.course.locator('#inputjugador0').fill('Ana');
    expect(await reader.clickAt('#trivialStartGame-0')).toBe('course');
    await expect(reader.course.locator(DICE)).toBeVisible();
}

/**
 * Put a part of the game in the middle of the frame, at once. The page scrolls smoothly, and
 * a click aimed at an element that is still on its way there lands where the element was.
 */
const bring = (course: Frame, selector: string) =>
    course.locator(selector).evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));

/**
 * From the board: roll the dice, move the piece, and get the question the test names.
 *
 * The game shuffles the questions of each topic when it loads, and asks the next one of the
 * topic the piece lands on. The test puts every topic just before the question it wants, so
 * that the same one comes whatever the dice and the square.
 */
async function ask(reader: OpenedPackage, question: string): Promise<void> {
    const { course } = reader;
    await expect(course.locator(BOARD)).toBeVisible({ timeout: 15000 });
    await bring(course, BOARD);
    await course.evaluate(text => {
        const game = (window as any).$eXeTrivial.options[0];
        game.activesQuestions = game.temas.map(
            (topic: { quextion: string }[]) => topic.findIndex(asked => asked.quextion === text) - 1,
        );
    }, question);

    // The dice comes back some seconds after an answer, and hides when it is clicked. The board
    // is laid out again when its room changes: a click that fell where the dice no longer is
    // is repeated.
    await expect(course.locator(DICE)).toBeVisible({ timeout: 15000 });
    await expect(async () => {
        await reader.clickAt(DICE);
        await expect(course.locator(DICE)).toBeHidden({ timeout: 2000 });
    }).toPass({ timeout: 15000 });

    // The squares the piece can go to show when the dice stops. The game's message of whose
    // turn it is covers some of them for a few seconds.
    await expect(course.locator(SQUARE).first()).toBeVisible();
    await expect(course.locator('#trivialMessage-0')).toBeHidden();
    expect(await reader.clickAt(SQUARE)).toBe('course');
    await expect(course.locator('#trivialQuestion-0')).toHaveText(question);
    await expect(course.locator(PANEL)).toBeVisible();
    await bring(course, PANEL);
}

/** Real clicks on an answer and on the game's check button. */
async function answer(reader: OpenedPackage, text: string): Promise<void> {
    expect(await reader.clickAt(`#trivialOptionsDiv-0 a:has-text("${text}")`)).toBe('course');
    expect(await reader.clickAt('#trivialButtonAnswer-0')).toBe('course');
}

/** The second of the clip, as the game reads it from its player. */
const clipSecond = (course: Frame) =>
    course.evaluate(() => (window as any).$eXeTrivial.options[0].player.getCurrentTime());

test.describe('Isolated viewer — the Trivial iDevice', () => {
    test('the first clip plays over the game’s video area, and a real answer scores', async ({ page }) => {
        const { provider, reader } = await open(page);
        const { course } = reader;
        await expect(page.locator('#course')).not.toHaveAttribute('sandbox', /allow-same-origin/);

        // As the page loads the question panel is not shown, so its video area has no place.
        // The viewer shows no player, and nothing has been asked of the provider.
        await expect(course.locator(VIDEO)).toBeHidden();
        await expect(reader.player).toHaveCount(0);
        expect(provider.providerRequests).toEqual([]);

        // The clip starts at the question's own second, without the provider's controls: the game asks for none.
        await begin(reader);
        await ask(reader, QUESTION.film);
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(await playerOf(player)).toMatchObject({ videoId: FILM, start: '10', autoplay: '1', controls: '0' });

        // The viewer's player is the panel's video area: same place, same size, and nothing written in it.
        await reader.expectPlayerOver(VIDEO, 1);
        await expect(course.locator(VIDEO)).toBeEmpty();
        await expect(course.getByText(BESIDE_NOTE)).toHaveCount(0);
        await expect(page.locator('.exe-media-float, .exe-media-panel__bar')).toHaveCount(0);
        // The game puts nothing over its video: a press on it is the provider's, as in an ordinary page.
        expect(await reader.targetAt(VIDEO)).toBe('player');

        // Back on its board the game has counted the right answer, and shows no video.
        await answer(reader, RIGHT);
        await expect(course.locator(BOARD)).toBeVisible({ timeout: 15000 });
        await expect(course.locator(POINTS)).toHaveText(/^[1-9]/);
        await reader.expectNoPlayerShown();
        expect(provider.playerLoads).toHaveLength(1);
    });

    test('an answer stops the clip', async ({ page }) => {
        const { reader } = await open(page);
        await begin(reader);
        await ask(reader, QUESTION.film);
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        await reader.expectPlayerOver(VIDEO, 1);

        // The board that follows the answer has no video: a clip left playing is heard there with nothing to stop it.
        await answer(reader, WRONG);
        await expect.poll(() => commandsOf(player)).toContain('pauseVideo');
    });

    test('a clip the author set to play without sound is muted', async ({ page }) => {
        const { reader } = await open(page);
        await begin(reader);
        // No question of the fixture is silent: this one is told so, as the saved game tells it.
        await reader.course.evaluate(text => {
            for (const topic of (window as any).$eXeTrivial.options[0].temas) {
                for (const asked of topic) if (asked.quextion === text) asked.soundVideo = 0;
            }
        }, QUESTION.film);

        await ask(reader, QUESTION.film);
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);

        await expect.poll(async () => (await playerOf(player)).muted).toBe(true);
    });

    test('the next clip is loaded into the same provider frame, and the player is gone on another page', async ({
        page,
    }) => {
        const { provider, reader } = await open(page);
        const { course } = reader;
        await begin(reader);
        await ask(reader, QUESTION.film);
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        await reader.expectPlayerOver(VIDEO, 1);

        // A wrong answer counts nothing, and the board has no video.
        await answer(reader, WRONG);
        await expect(course.locator(BOARD)).toBeVisible({ timeout: 15000 });
        await expect(course.locator(POINTS)).toHaveText('0');
        await reader.expectNoPlayerShown();

        // The second clip goes to the player that is there, from its own first second.
        await ask(reader, QUESTION.demo);
        await reader.expectPlayerOver(VIDEO, 1);
        await expect.poll(() => callsOf(player)).toContainEqual({ name: 'loadVideoById', args: [DEMO, 30] });
        expect((await playerOf(player)).videoId).toBe(DEMO);
        await expect(page.locator(INLINE_PLAYER_FRAME)).toHaveCount(1);
        expect(provider.playerLoads).toHaveLength(1);

        // Another page of the package has no video, and the viewer no player.
        await reader.goto('html/second-page.html');
        await expect(course.locator('main')).toContainText('A page with no video.');
        await expect(reader.player).toHaveCount(0);
        await expect(page.locator('.exe-media-clip, .exe-media-float')).toHaveCount(0);
    });

    test('a clip that is only heard plays on with no picture, and a question in words has no video', async ({
        page,
    }) => {
        const { provider, reader } = await open(page);
        const { course } = reader;
        await begin(reader);
        await ask(reader, QUESTION.heard);
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(await playerOf(player)).toMatchObject({ videoId: FILM, start: '12', autoplay: '1', muted: false });

        // The game shows its cover where the video would be, and the viewer no picture.
        await expect(course.locator(COVER)).toBeVisible();
        await expect(course.locator(VIDEO)).toBeHidden();
        await reader.expectNoPlayerShown();

        // The clip goes on unseen: the game reads its seconds as they pass, and nothing has stopped or silenced it.
        await report(player, { currentTime: 14, duration: 600, playerState: 1 });
        await expect.poll(() => clipSecond(course)).toBe(14);
        await report(player, { currentTime: 16, duration: 600, playerState: 1 });
        await expect.poll(() => clipSecond(course)).toBe(16);
        await reader.expectNoPlayerShown();
        expect(await commandsOf(player)).not.toContain('pauseVideo');
        expect((await playerOf(player)).muted).toBe(false);

        // A question in words shows the cover too, and no player.
        await answer(reader, WRONG);
        await ask(reader, QUESTION.words);
        await expect(course.locator(COVER)).toBeVisible();
        await expect(course.locator(VIDEO)).toBeHidden();
        await reader.expectNoPlayerShown();
        expect(provider.playerLoads).toHaveLength(1);
    });

    test('the player follows the video area when the page scrolls and when the menu closes', async ({ page }) => {
        const { reader } = await open(page);
        const { course } = reader;
        await begin(reader);
        await ask(reader, QUESTION.film);
        await reader.expectPlayerOver(VIDEO, 1);
        const atRest = await reader.boxOf(VIDEO);

        // Scrolled, the video area is higher in the frame, and so is the player. (A theme may
        // scroll smoothly: the video area is waited for, and then the player over it.)
        await course.evaluate(() => window.scrollBy({ top: 100, behavior: 'instant' }));
        await expect.poll(async () => (await reader.boxOf(VIDEO)).y).toBeCloseTo(atRest.y - 100, 0);
        await reader.expectPlayerOver(VIDEO, 1);

        // The menu closes and the game takes its room: the video area moves across, and the player with it.
        await course.locator('#siteNavToggler').click();
        await expect(course.locator('body')).toHaveClass(/siteNav-off/);
        await expect.poll(async () => (await reader.boxOf(VIDEO)).x).toBeLessThan(atRest.x - 50);
        await reader.expectPlayerOver(VIDEO, 1);
    });

    test('in the game’s own fullscreen the player is still the video area, and a real answer still scores', async ({
        page,
    }) => {
        const { reader } = await open(page);
        const { course } = reader;
        await begin(reader);

        // The game's fullscreen is the viewer's: the course frame covers the screen.
        expect(await reader.clickAt('#trivialLinkFullScreen-0')).toBe('course');
        await expect.poll(() => course.evaluate(() => document.fullscreenElement?.id)).toBe('trivialMainContainer-0');
        await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('course');

        await ask(reader, QUESTION.film);
        await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        await reader.expectPlayerOver(VIDEO, 1);
        // Nothing beside a fullscreen element is painted: the player is in the top layer, over the frame.
        expect(await page.evaluate(() => document.querySelector('.exe-media-clip')?.matches(':popover-open'))).toBe(
            true,
        );

        await answer(reader, RIGHT);
        await expect(course.locator(BOARD)).toBeVisible({ timeout: 15000 });
        await expect(course.locator(POINTS)).toHaveText(/^[1-9]/);
        await reader.expectNoPlayerShown();
    });
});
