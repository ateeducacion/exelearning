import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

import { FILM, INLINE_PLAYER, INLINE_PLAYER_FRAME, openPackage, type OpenedPackage } from '../helpers/opaque-reader';
import { hasWebGL } from '../helpers/workarea-helpers';
import {
    installProvider,
    playerOf,
    scriptedPlayerFrame,
    type ProviderOptions,
} from '../helpers/scripted-video-provider';

/**
 * The embeds an author writes in the content of a package, in the isolated viewer.
 *
 * The course page is sandboxed and has no origin, so no provider's player runs in it. Each
 * provider frame is a box of the same size with a Play button, and the viewer page mounts
 * the player over the box when the button is pressed: where the frame is in an ordinary
 * page, for as long as the box is shown. A frame the page adds while a press is being
 * answered (a lightbox, a hotspot) is played without a second press.
 *
 * The packages are exported from fixtures and shown by the released reader and bundles
 * (helpers/opaque-reader.ts). The provider is scripted, and nothing else leaves the machine.
 */
const YOUTUBE = `https://www.youtube.com/embed/${FILM}`;
const VIMEO = 'https://player.vimeo.com/video/76979871';
/** A video that plays in the player its publisher configured, which the address names. */
const DAILYMOTION = 'https://geo.dailymotion.com/player/xtv3w.html?video=xc7eaxq';
const FACADE = '[data-exe-embed-facade]';

/** A provider frame as an author writes one. Its class is how a test finds it, and the box that stands for it. */
const frame = (name: string, src: string, size = 'width="480" height="270"', style = '') =>
    `<iframe class="${name}" title="${name}" src="${src}" ${size}${style ? ` style="${style}"` : ''}></iframe>`;

/**
 * The places an author puts a frame in, one text iDevice each: a section of an accordion, a
 * tab, the alignments, the ways of giving a size, and the short address of a video.
 */
const PLACES = [
    `<div class="exe-fx exe-accordion"><h2>First section</h2><p>Text of the first section.</p><h2>Second section</h2><p>${frame('in-accordion', YOUTUBE)}</p></div>`,
    `<div class="exe-fx exe-tabs"><h2>First tab</h2><p>Text of the first tab.</p><h2>Second tab</h2><p>${frame('in-tab', VIMEO)}</p></div>`,
    `<p style="text-align: center;">${frame('centred', VIMEO)}</p>` +
        `<p>${frame('centred-block', VIMEO, 'width="480" height="270"', 'display: block; margin-left: auto; margin-right: auto;')}</p>` +
        `<p>${frame('floated', VIMEO, 'width="320" height="180"', 'float: right; margin: 0 0 1em 1em;')}Text beside the video that floats to the right.</p><p style="clear: both;">After the float.</p>` +
        `<p>${frame('side-a', VIMEO, 'width="260" height="146"')} ${frame('side-b', VIMEO, 'width="260" height="146"')}</p>`,
    `<p>${frame('share', VIMEO, 'width="50%" height="200"')}</p>` +
        `<p>${frame('shaped', VIMEO, '', 'width: 100%; aspect-ratio: 16 / 9; border: 0;')}</p>` +
        `<p>${frame('unsized', VIMEO, '')}</p>` +
        `<div style="position: relative; padding-bottom: 56.25%; height: 0; overflow: hidden;">${frame('wrapped', DAILYMOTION, 'width="100%" height="100%"', 'position: absolute; left: 0; top: 0; width: 100%; height: 100%;')}</div>`,
    `<p>${frame('short-address', 'https://dai.ly/xc7eaxq')}</p>`,
];
/** The frames of {@link PLACES} that are laid out when the page loads. */
const LAID_OUT = ['centred', 'centred-block', 'floated', 'side-a', 'side-b', 'share', 'shaped', 'unsized', 'wrapped'];

/**
 * A page that shows two videos at once when its button is pressed, as a gallery does: its
 * script writes both frames under the one press.
 */
const TWO_AT_ONCE = `<p><button type="button" class="show-both">Show both videos</button></p><p class="both"></p>
<script>
document.querySelector('.show-both').addEventListener('click', function () {
    for (const [name, src] of ${JSON.stringify([
        ['first', YOUTUBE],
        ['second', VIMEO],
    ])}) {
        const video = document.createElement('iframe');
        video.className = video.title = name;
        video.src = src;
        video.width = 480;
        video.height = 270;
        document.querySelector('.both').append(video);
    }
});
</script>`;
/** A frame that fills its column up to a width its author set, as a responsive embed code is written. */
const CAPPED = `<p>${frame('capped', YOUTUBE, '', 'width:100%;max-width:560px;aspect-ratio:16/9')}</p>`;

const derived = new Map<string, string>();

/**
 * The fixture `remote-video-embed-codes` with `contents` as the content of its text iDevices,
 * in order, written once per worker. An iDevice there is no content for is left empty.
 * @returns the path of the package
 */
function packageOf(contents: string[]): string {
    const key = contents.join('\n');
    let path = derived.get(key);
    if (path) return path;
    const files = unzipSync(
        readFileSync(join(__dirname, '../../../fixtures/external-media/remote-video-embed-codes.elpx')),
    );
    let next = 0;
    files['content.xml'] = strToU8(
        strFromU8(files['content.xml']).replace(
            /<htmlView>[\s\S]*?<jsonProperties><!\[CDATA\[([\s\S]*?)\]\]><\/jsonProperties>/g,
            (_, json) => {
                const html = contents[next++] ?? '';
                const properties = JSON.stringify({ ...JSON.parse(json), textTextarea: html });
                return `<htmlView><![CDATA[${html}]]></htmlView>\n<jsonProperties><![CDATA[${properties}]]></jsonProperties>`;
            },
        ),
    );
    const dir = mkdtempSync(join(tmpdir(), 'exe-embeds-'));
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
    path = join(dir, 'embeds.elpx');
    writeFileSync(path, zipSync(files));
    derived.set(key, path);
    return path;
}

/** The package whose five text iDevices hold {@link PLACES}. */
const places = () => packageOf(PLACES);

/** The scripted provider, on a page that reaches nothing else outside this machine. */
async function provider(page: Page, options: ProviderOptions = { autoplay: true }) {
    // Registered first, so asked last: whatever the scripted provider does not answer.
    await page.route('https://**', route => route.abort());
    return installProvider(page, options);
}

/**
 * A real click at the centre of a course element, once the element is where it stays.
 *
 * It is brought into the frame at once, because the page scrolls smoothly, and waited for
 * until two looks find it at the same place and on top there: a section that is opening
 * moves what is in it and clips it, and a click aimed on the way lands on something else.
 * @returns who took it
 */
async function press(reader: OpenedPackage, selector: string) {
    const target = reader.course.locator(selector).first();
    await target.evaluate(node => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
    let before = '';
    await expect
        .poll(async () => {
            const now = await target.evaluate(node => {
                const { x, y, width, height } = node.getBoundingClientRect();
                const top = document.elementFromPoint(x + width / 2, y + height / 2);
                return node.contains(top) ? `${x} ${y}` : '';
            });
            const still = now !== '' && now === before;
            before = now;
            return still;
        })
        .toBe(true);
    return reader.clickAt(selector);
}

test.describe('Isolated viewer — embeds written in the content', () => {
    for (const { where, enter, leave, box, address } of [
        {
            where: 'a section of an accordion',
            enter: 'Second section',
            leave: 'First section',
            box: '.in-accordion',
            address: `https://www.youtube-nocookie.com/embed/${FILM}`,
        },
        { where: 'a tab', enter: 'Second tab', leave: 'First tab', box: '.in-tab', address: VIMEO },
    ]) {
        test(`Play works in ${where}, and the player is closed when it is left`, async ({ page }) => {
            const scripted = await provider(page);
            const reader = await openPackage(page, places());
            const { course } = reader;
            await expect(course.locator(box)).toBeHidden();

            // Opened, the box is the size the author gave the frame. A real click on its button plays it there.
            await course.getByRole('link', { name: enter }).click();
            await expect.poll(async () => (await reader.boxOf(box)).height).toBe(270);
            expect(scripted.providerRequests).toEqual([]);
            expect(await press(reader, `${box} button`)).toBe('course');
            const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
            expect(player.url().split('?')[0]).toBe(address);
            expect((await playerOf(player)).autoplay).toBe('1');
            await expect(course.locator(box)).toHaveAttribute('data-exe-embed-facade', 'open');
            await reader.expectPlayerOver(box);

            // Left, the box is not shown, and the viewer has no player: nothing plays on unseen.
            await course.getByRole('link', { name: leave }).click();
            await expect(course.locator(box)).toBeHidden();
            await expect(reader.player).toHaveCount(0);
            await expect(course.locator(box)).toHaveAttribute('data-exe-embed-facade', 'idle');
            expect(scripted.playerLoads).toHaveLength(1);
        });
    }

    for (const width of [1000, 420]) {
        test(`the boxes are where an ordinary page has the frames, and as big, in a frame ${width} wide`, async ({
            page,
            context,
        }) => {
            /** Where each frame or box is in the page, how it floats, and how tall the page is. */
            const measure = async (reader: OpenedPackage) => ({
                boxes: await Promise.all(LAID_OUT.map(name => reader.boxOf(`.${name}`))),
                floats: await reader.course.evaluate(
                    names => names.map(name => getComputedStyle(document.querySelector(`.${name}`) as Element).float),
                    LAID_OUT,
                ),
                height: await reader.course.evaluate(() => document.documentElement.scrollHeight),
            });

            // The same export as an ordinary page, where the frames are the provider's own.
            const ordinary = await context.newPage();
            await provider(ordinary, { reference: true });
            const reference = await openPackage(ordinary, places(), { reference: true, width });
            await expect(reference.course.locator('iframe.centred')).toBeVisible();
            const expected = await measure(reference);
            await ordinary.close();

            await provider(page);
            const reader = await openPackage(page, places(), { width });
            await expect(reader.course.locator(`${FACADE}.centred`)).toBeVisible();
            const found = await measure(reader);

            for (const [index, name] of LAID_OUT.entries()) {
                for (const side of ['x', 'y', 'width', 'height'] as const) {
                    expect(found.boxes[index][side], `${side} of the frame "${name}"`).toBeCloseTo(
                        expected.boxes[index][side],
                        0,
                    );
                }
            }
            expect(found.floats).toEqual(expected.floats);
            expect(found.height).toBe(expected.height);

            // And the player is the size of its box, where the box floats beside the text.
            expect(await press(reader, '.floated button')).toBe('course');
            await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
            await reader.expectPlayerOver('.floated');
        });
    }

    test('a frame its author gave a widest width is no wider than that in a wider column, and neither is its player', async ({
        page,
        context,
    }) => {
        const capped = packageOf([CAPPED]);
        /** Wide enough for a column that is much wider than the frame may be. */
        const width = 1300;

        // The same export as an ordinary page: the frame stops at 560, in a column with room for more.
        const ordinary = await context.newPage();
        await provider(ordinary, { reference: true });
        const reference = await openPackage(ordinary, capped, { reference: true, width });
        await expect(reference.course.locator('iframe.capped')).toBeVisible();
        const expected = await reference.boxOf('.capped');
        const column = await reference.boxOf('p:has(> .capped)');
        await ordinary.close();
        expect(expected.width).toBe(560);
        expect(column.width).toBeGreaterThan(800);

        // The box is told to be no wider than its container only when its author set no
        // limit: with that over the author's own, it fills the column and is taller for it.
        await provider(page);
        const reader = await openPackage(page, capped, { width });
        await expect(reader.course.locator(`${FACADE}.capped`)).toBeVisible();
        const found = await reader.boxOf('.capped');
        for (const side of ['x', 'y', 'width', 'height'] as const) {
            expect(found[side], `${side} of the box`).toBeCloseTo(expected[side], 0);
        }

        expect(await press(reader, '.capped button')).toBe('course');
        await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        await reader.expectPlayerOver('.capped');
        expect((await reader.playerBox())?.width).toBeCloseTo(560, 0);
    });

    test('the Dailymotion player an address names is mounted as itself, and the short address of a video resolves', async ({
        page,
    }) => {
        const scripted = await provider(page);
        const reader = await openPackage(page, 'remote-video-embed-codes');
        const box = reader.course.locator(FACADE).first();

        // The embed code of the provider: a box with a Play button and the provider's name.
        await expect(box.getByRole('button')).toHaveText('Play');
        await expect(box).toContainText('geo.dailymotion.com');
        expect(scripted.providerRequests).toEqual([]);

        // The same player and the same video as the address: this video plays in no other.
        expect(await press(reader, `${FACADE} button`)).toBe('course');
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(player.url()).toBe(DAILYMOTION);
        await expect(box).toHaveAttribute('data-exe-embed-facade', 'open');
        await reader.expectPlayerOver(FACADE);

        // The short address names the video and no player: it is the provider's own embed of that video.
        const short = await openPackage(page, places());
        await expect(short.course.locator('.short-address').getByRole('button')).toHaveText('Play');
        expect(await press(short, '.short-address button')).toBe('course');
        const other = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(other.url()).toBe('https://www.dailymotion.com/embed/video/xc7eaxq');
        await short.expectPlayerOver('.short-address');
    });

    test('only one video plays at a time: the next one takes the player, and the box before it is free again', async ({
        page,
    }) => {
        const scripted = await provider(page);
        const reader = await openPackage(page, 'remote-video-embed-codes');
        const boxes = reader.course.locator(FACADE);
        await expect(boxes).toHaveCount(4);
        const states = () => boxes.evaluateAll(all => all.map(box => box.getAttribute('data-exe-embed-facade')));
        /** Press Play in a box and wait for the one player there is to be over it. */
        const play = async (index: number) => {
            const box = `${FACADE} >> nth=${index}`;
            expect(await press(reader, `${box} >> button`)).toBe('course');
            await expect(boxes.nth(index)).toHaveAttribute('data-exe-embed-facade', 'open');
            await reader.expectPlayerOver(box);
            return (await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME)).url().split('?')[0];
        };

        expect(await play(2)).toBe(`https://www.youtube-nocookie.com/embed/${FILM}`);
        expect(await states()).toEqual(['idle', 'idle', 'open', 'idle']);

        expect(await play(3)).toBe(VIMEO);
        expect(await states()).toEqual(['idle', 'idle', 'idle', 'open']);

        expect(await play(0)).toBe('https://geo.dailymotion.com/player/xtv3w.html');
        expect(await states()).toEqual(['open', 'idle', 'idle', 'idle']);
        expect(scripted.playerLoads).toHaveLength(3);
    });

    /** A frame is a stop of the Tab key, and the next one is in the provider's controls. */
    test('Enter on Play takes the keyboard to the player, and Tab from there into the provider', async ({ page }) => {
        await provider(page);
        const reader = await openPackage(page, 'remote-video-embed-codes');
        /** What has the keyboard in the viewer page: the course, the player, or the provider's frame in it. */
        const focused = () =>
            page.evaluate(inline => {
                const at = document.activeElement;
                if (!at?.closest(inline)) return at?.id;
                return at.tagName === 'IFRAME' ? 'provider' : 'player';
            }, INLINE_PLAYER);

        await reader.course.locator(`${FACADE} button`).first().focus();
        expect(await focused()).toBe('course');
        await page.keyboard.press('Enter');
        await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);

        await expect.poll(focused).toBe('player');
        await page.keyboard.press('Tab');
        expect(await focused()).toBe('provider');
    });

    test('a lightbox link to a provider plays at once in the lightbox, and stops when it is closed', async ({
        page,
    }) => {
        const scripted = await provider(page);
        const reader = await openPackage(page, 'lightbox-media');
        const { course } = reader;
        const shown = `#pp_full_res ${FACADE}`;

        // One press, on the link: the frame the lightbox writes is played where the lightbox shows it.
        await course.getByRole('link', { name: 'Big Buck Bunny on YouTube' }).click();
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect(await playerOf(player)).toMatchObject({ videoId: FILM, autoplay: '1' });
        await expect(course.locator(shown)).toHaveAttribute('data-exe-embed-facade', 'open');
        await reader.expectPlayerOver(shown);
        expect(scripted.playerLoads).toHaveLength(1);

        // The lightbox's own Close is not under the player, and takes the player away with it.
        expect(await reader.clickAt('a.pp_close')).toBe('course');
        await expect(course.locator('.pp_pic_holder')).toHaveCount(0);
        await expect(reader.player).toHaveCount(0);

        // The lightbox gives Vimeo's frame a width with more than a number in it. The box is
        // as wide as a browser makes that frame: the number it starts with.
        await course.getByRole('link', { name: 'The player of Vimeo' }).click();
        await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        await expect.poll(() => course.locator(shown).evaluate(node => node.getBoundingClientRect().width)).toBe(500);
        await reader.expectPlayerOver(shown);
    });

    test('a hotspot of the 360 viewer that shows a provider video plays it without a second press', async ({
        page,
    }) => {
        await provider(page);
        // The viewer draws its hotspots with WebGL, which Firefox lacks on the GPU-less runners.
        // https://github.com/exelearning/exelearning/issues/2547
        test.skip(!(await hasWebGL(page)), 'This browser has no WebGL to draw the viewer with (issue #2547)');
        const reader = await openPackage(page, 'three-sixty-video-hotspots');
        const { course } = reader;
        const shown = `.three-sixty-viewer-modal ${FACADE}`;

        // One press, on the hotspot: the frame the viewer writes in its dialog is played there.
        await course.getByRole('button', { name: 'Big Buck Bunny' }).click();
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        expect((await playerOf(player)).videoId).toBe(FILM);
        await expect(course.locator(shown)).toHaveAttribute('data-exe-embed-facade', 'open');
        await reader.expectPlayerOver(shown);

        // The dialog's own Close is not under the player, and takes the player away with it.
        expect(await reader.clickAt('.three-sixty-viewer-modal-close')).toBe('course');
        await expect(course.locator('.three-sixty-viewer-modal')).toHaveCount(0);
        await expect(reader.player).toHaveCount(0);
    });

    test('two videos a script shows under one press: the last has the player, and the first can still be played', async ({
        page,
    }) => {
        await provider(page);
        const reader = await openPackage(page, packageOf([TWO_AT_ONCE]));
        const first = reader.course.locator(`${FACADE}.first`);
        const second = reader.course.locator(`${FACADE}.second`);
        /** The address of the one player there is. */
        const playing = async () => (await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME)).url().split('?')[0];

        // One press, on the page's own button: both frames are written and both are asked
        // for at once. There is one player, and the last to ask has it.
        expect(await press(reader, '.show-both')).toBe('course');
        await expect(second).toHaveAttribute('data-exe-embed-facade', 'open');
        await reader.expectPlayerOver('.second');
        expect(await playing()).toBe(VIMEO);

        // The first lost the player before it had heard anything of it. It is told so: left
        // waiting for an answer that never comes, its Play button stays disabled for good.
        await expect(first).toHaveAttribute('data-exe-embed-facade', 'idle');
        await expect(first.getByRole('button')).toBeEnabled();

        // And its button plays it: the player goes to the first box, and the second is free again.
        expect(await press(reader, '.first button')).toBe('course');
        await expect(first).toHaveAttribute('data-exe-embed-facade', 'open');
        await expect(second).toHaveAttribute('data-exe-embed-facade', 'idle');
        await reader.expectPlayerOver('.first');
        expect(await playing()).toBe(`https://www.youtube-nocookie.com/embed/${FILM}`);
    });

    test('a header of the page that stays put while the page scrolls is not covered by the player', async ({
        page,
    }) => {
        await provider(page);
        const reader = await openPackage(page, 'remote-video-embed-codes', { theme: 'flux' });
        const { course } = reader;
        const header = '.main-header';
        const box = `${FACADE} >> nth=2`;
        await expect(course.locator(header)).toHaveCSS('position', 'fixed');
        expect(await press(reader, `${box} >> button`)).toBe('course');
        await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
        await reader.expectPlayerOver(box);
        expect(await reader.targetAt(box)).toBe('player');

        // Scrolled until the top of the video is under the header.
        const edge = (await reader.boxOf(header)).height;
        const top = (await reader.boxOf(box)).y;
        await course.evaluate(by => window.scrollBy({ top: by, behavior: 'instant' }), top - edge + 60);
        await expect.poll(async () => (await reader.boxOf(box)).y).toBeCloseTo(edge - 60, 0);
        await reader.expectPlayerOver(box);

        // The middle of the header is inside the rectangle of the video, and it is the header
        // that the viewer page leaves on top there. Under the header the video is as it was.
        const slot = await reader.boxOf(box);
        const bar = await reader.boxOf(header);
        const middle = { x: bar.x + bar.width / 2, y: bar.y + bar.height / 2 };
        expect(middle.x).toBeGreaterThan(slot.x);
        expect(middle.x).toBeLessThan(slot.x + slot.width);
        expect(middle.y).toBeGreaterThan(slot.y);
        await expect.poll(() => reader.targetAt(header)).toBe('course');
        expect(await reader.targetAt(box)).toBe('player');
    });
});
