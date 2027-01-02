import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type Frame, type Locator, type Page } from '@playwright/test';
import { strFromU8, strToU8, type Unzipped, unzipSync, zipSync } from 'fflate';

import { INLINE_PLAYER_FRAME, openPackage } from '../helpers/opaque-reader';
import { installProvider, playerIsBuilt, playTo, scriptedPlayerFrame } from '../helpers/scripted-video-provider';

/**
 * The links and the files of an exported package, in the isolated viewer.
 *
 * The course page is a sandboxed document with no address of its own. A file of the package
 * reaches it under an address minted in the frame, which has no name; a relative address
 * that a script writes at run time resolves against nothing; the sandbox opens no window;
 * and the page cannot assign its own location. The reader stands in for each of these, and
 * this spec walks them on real exports shown by the released reader (helpers/opaque-reader.ts).
 */

/** Two pages: `Home` and `Second page`, which reads "A page with no video." */
const PAGES = 'interactive-video-pages';
/** Lightbox links to `clip.mp4`, `tone.mp3` and `card.png` of the package. */
const LIGHTBOX = 'lightbox-media';
const LIGHTBOX_FIXTURE = resolve(__dirname, `../../../fixtures/external-media/${LIGHTBOX}.elpx`);
const NARROW = 420;
const WIDE = 1000;

/**
 * Whether a theme closes its menu on the page a menu link leads to, on a narrow screen.
 * The base theme leaves its menu as it is on every page.
 */
const CLOSES_ITS_MENU = { base: false, intef: true, universal: true };

/**
 * What a theme that closes its menu did on a narrow screen in packages exported by earlier
 * versions: it cancelled a click on the link itself and assigned the location with the closed
 * menu in it. And what such a theme does still: the button that unfolds a submenu is inside
 * the link of its page, with its click cancelled. Here that button marks the page a moment
 * later, which a page that had been left would not be.
 */
const CANCELLING_MENU_SCRIPT = `
$(function () {
    $('#siteNav a').off('click').on('click', function (event) {
        if (event.target.nodeName !== 'A') return;
        event.preventDefault();
        window.location = $exeExport.setUrlParam(this.getAttribute('href'), 'nav', 'false');
    });
    $('#siteNav a').first().append('<button id="unfold" type="button">More</button>');
    $('#unfold').on('click', function (event) {
        event.preventDefault();
        setTimeout(function () { document.body.setAttribute('data-unfolded', ''); }, 300);
    });
});`;

/** Show a package as an earlier version exported it: the export is changed on its way to the viewer. */
async function exportedEarlier(page: Page, change: (files: Unzipped) => void): Promise<void> {
    await page.route('**/package.zip', async route => {
        const files = unzipSync(await (await route.fetch()).body());
        change(files);
        await route.fulfill({ contentType: 'application/zip', body: Buffer.from(zipSync(files)) });
    });
}

/** A real click on the menu's link to the second page, and the wait for that page with its scripts run. */
async function followMenuLink(course: Frame): Promise<void> {
    await course.locator('#siteNav').getByRole('link', { name: 'Second page' }).click();
    await expect(course.locator('main')).toContainText('A page with no video.');
    await expect.poll(() => course.evaluate(() => document.readyState)).toBe('complete');
}

async function expectMenu(course: Frame, state: 'open' | 'closed'): Promise<void> {
    await expect(course.locator('#siteNavToggler')).toHaveAttribute(
        'aria-expanded',
        state === 'open' ? 'true' : 'false',
    );
    if (state === 'open') await expect(course.locator('#siteNav')).toBeVisible();
    else await expect(course.locator('#siteNav')).toBeHidden();
}

/** Start a media element without its sound and wait until its clock has moved. */
async function expectToPlay(media: Locator): Promise<void> {
    await media.evaluate((element: HTMLMediaElement) => {
        element.muted = true;
        return element.play();
    });
    await expect.poll(() => media.evaluate((element: HTMLMediaElement) => element.currentTime)).toBeGreaterThan(0);
}

/**
 * Whether the background that an element's style names is a picture the page can load.
 * It is fetched as the style has it: an image element would have the viewer resolve its `src`.
 */
const hasItsPicture = (element: Locator) =>
    element.evaluate(node => {
        const address = /^url\("(.*)"\)$/.exec(getComputedStyle(node).backgroundImage)?.[1];
        if (!address) return false;
        return fetch(address).then(
            async answer => (await answer.blob()).type.startsWith('image/'),
            () => false,
        );
    });

test.describe('Isolated viewer — the course menu', () => {
    for (const [theme, closes] of Object.entries(CLOSES_ITS_MENU)) {
        test(`${theme}: on a narrow screen a menu link changes the page, and the menu is ${
            closes ? 'closed' : 'left open'
        } there`, async ({ page }) => {
            // The ordinary page first, then the isolated viewer: the same walk and the same result.
            for (const reference of [true, false]) {
                const { course } = await openPackage(page, PAGES, { theme, width: NARROW, reference });
                await expectMenu(course, 'open');
                await followMenuLink(course);
                await expectMenu(course, closes ? 'closed' : 'open');
            }
        });

        test(`${theme}: on a wide screen the menu stays open on the next page`, async ({ page }) => {
            const { course } = await openPackage(page, PAGES, { theme, width: WIDE });
            await followMenuLink(course);
            await expectMenu(course, 'open');
        });
    }

    test('a menu link whose click the theme cancels is still followed, with the menu closed', async ({ page }) => {
        await exportedEarlier(page, files => {
            files['theme/style.js'] = strToU8(strFromU8(files['theme/style.js']) + CANCELLING_MENU_SCRIPT);
        });
        const { course } = await openPackage(page, PAGES, { theme: 'intef', width: NARROW });
        // A cancelled click on the button inside a menu link stays on the page.
        await course.locator('#unfold').click();
        await expect(course.locator('body[data-unfolded]')).toBeAttached();
        await followMenuLink(course);
        await expectMenu(course, 'closed');
    });
});

test.describe('Isolated viewer — sound and video of the package', () => {
    /** Two cues of one second each, as SubRip and as WebVTT. */
    const SRT = '1\n00:00:00,000 --> 00:00:01,000\nSRT cue one.\n\n2\n00:00:01,000 --> 00:00:02,000\nSRT cue two.\n';
    const VTT =
        'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nVTT cue one.\n\n00:00:01.000 --> 00:00:02.000\nVTT cue two.\n';
    const RESOURCES = '{{context_path}}/content/resources/';
    /**
     * A video the browser subtitles itself, and one for the JavaScript player, which reads `.srt`.
     * The exporter writes `.srt` as `.vtt`: with one name for both, either file may be the `clip_1.vtt`.
     */
    const SUBTITLED = `<p><video id="subtitled" width="320" height="180" controls="controls">
<source src="${RESOURCES}clip.mp4" type="video/mp4" />
<track label="Subtitles" kind="subtitles" srclang="en" default="default" src="${RESOURCES}clip.vtt" /></video></p>
<p><video class="mediaelement" width="320" height="180" controls="controls">
<source src="${RESOURCES}clip.mp4" />
<track label="Subtitles" kind="subtitles" srclang="en" src="${RESOURCES}words.srt" /></video></p>`;

    let workdir: string;
    /** The lightbox fixture with one more text iDevice, which holds the two subtitled videos. */
    let subtitled: string;

    test.beforeAll(() => {
        const files = unzipSync(readFileSync(LIGHTBOX_FIXTURE));
        const content = strFromU8(files['content.xml']);
        const [first] = content.match(/<odeComponent>[\s\S]*?<\/odeComponent>/) as RegExpMatchArray;
        const ideviceId = 'idevice-subtitled-videos';
        const json = JSON.stringify({ ideviceId, textTextarea: SUBTITLED });
        const added = first
            .replace(/<odeIdeviceId>.*?<\/odeIdeviceId>/, () => `<odeIdeviceId>${ideviceId}</odeIdeviceId>`)
            .replace(/<htmlView>[\s\S]*?<\/htmlView>/, () => `<htmlView><![CDATA[${SUBTITLED}]]></htmlView>`)
            .replace(
                /<jsonProperties>[\s\S]*?<\/jsonProperties>/,
                () => `<jsonProperties><![CDATA[${json}]]></jsonProperties>`,
            )
            .replace(/<odeComponentsOrder>\d+/, '<odeComponentsOrder>2');
        files['content.xml'] = strToU8(content.replace(first, () => `${first}\n${added}`));
        files['content/resources/clip.vtt'] = strToU8(VTT);
        files['content/resources/words.srt'] = strToU8(SRT);
        workdir = mkdtempSync(join(tmpdir(), 'exe-package-links-'));
        subtitled = join(workdir, 'subtitled-videos.elpx');
        writeFileSync(subtitled, zipSync(files));
    });

    test.afterAll(() => rmSync(workdir, { recursive: true, force: true }));

    test('a lightbox link to a video and to a sound opens a player that plays the file', async ({ page }) => {
        const reader = await openPackage(page, LIGHTBOX);
        const { course } = reader;

        for (const { link, tag, file, type } of [
            { link: 'A test pattern (video)', tag: 'video', file: 'clip.mp4', type: 'video/mp4' },
            { link: 'A tone (sound)', tag: 'audio', file: 'tone.mp3', type: 'audio/mpeg' },
        ]) {
            await course.getByRole('link', { name: link }).click();

            // The lightbox shows a player, not a picture that cannot be drawn, on the file of the package.
            const media = course.locator(`#pp_full_res ${tag}`);
            await expect(media).toBeVisible();
            await expect(course.locator('#pp_full_res img')).toHaveCount(0);
            // The page reads the kind of file from the end of its address, for the player and for this label.
            await expect(course.locator('.exe-media-download a')).toHaveText(file.split('.')[1]);
            const loaded = await media.evaluate(async (node: HTMLMediaElement) => {
                const source = node.getAttribute('src') ?? node.querySelector('source')?.getAttribute('src') ?? '';
                return { source, type: (await (await fetch(source)).blob()).type };
            });
            expect(loaded.source).toMatch(new RegExp(`^blob:.+${file.replace('.', '\\.')}$`));
            expect(loaded.type).toBe(type);
            await expectToPlay(media);

            // Nothing the viewer draws is over the lightbox's own Close.
            expect(await reader.targetAt('a.pp_close')).toBe('course');
            await course.locator('.pp_pic_holder a.pp_close').click();
            await expect(course.locator('.pp_pic_holder')).toHaveCount(0);
        }
    });

    test('a video shows the cue of its WebVTT track', async ({ page }) => {
        const { course } = await openPackage(page, subtitled);
        const video = course.locator('#subtitled');
        // The file has an address made in the frame, and its name at the end of it.
        await expect(video.locator('track')).toHaveAttribute('src', /^blob:.+#\/clip\.vtt$/);
        await expectToPlay(video);

        // Half a second in, whatever the clock says by now: the first cue is the one on show.
        await video.evaluate((element: HTMLVideoElement) => {
            element.pause();
            element.currentTime = 0.5;
        });
        await expect
            .poll(() =>
                video.evaluate(({ textTracks: [track] }: HTMLVideoElement) => ({
                    mode: track.mode,
                    cues: Array.from(track.activeCues ?? [], cue => (cue as VTTCue).text),
                })),
            )
            .toEqual({ mode: 'showing', cues: ['VTT cue one.'] });
    });

    test('the JavaScript player takes a video with an .srt track and shows its cue', async ({ page }) => {
        // The exporter writes every .srt track as WebVTT, so only a package exported by an
        // earlier version still names one. Such a page has the track and its file as authored.
        await exportedEarlier(page, files => {
            files['index.html'] = strToU8(
                strFromU8(files['index.html']).replace(
                    /(<video class="mediaelement"[^>]*>\s*<source[^>]*>\s*<track[^>]*\ssrc=")[^"]+/,
                    '$1content/resources/words.srt',
                ),
            );
            files['content/resources/words.srt'] = strToU8(SRT);
        });
        const { course } = await openPackage(page, subtitled);

        // The page hands the video to the player only when it reads ".srt" at the end of a track's address.
        const player = course.locator('.mejs-container');
        await expect(player).toBeVisible();
        const video = player.locator('video');
        await expectToPlay(video);
        await player.locator('.mejs-captions-button').hover();
        await player.locator('.mejs-captions-selector input[value="en"]').check();
        await video.evaluate((element: HTMLVideoElement) => {
            element.pause();
            element.currentTime = 0.5;
        });
        await expect(player.locator('.mejs-captions-text')).toHaveText('SRT cue one.');
        await expect(player.locator('.mejs-captions-text')).toBeVisible();
    });
});

test.describe('Isolated viewer — what a game asks of the page', () => {
    // A game names the pictures of its own directory in the styles it sets while it runs.
    test('the markers of a map have the picture the game gives them', async ({ page }) => {
        const { course } = await openPackage(page, 'game-mapa-video');
        const markers = course.locator('#mapaMultimedia-0 .MQP-Point');
        await expect(markers).toHaveCount(3);
        for (const marker of await markers.all()) {
            await expect(marker).toBeVisible();
            await expect.poll(() => hasItsPicture(marker)).toBe(true);
        }
    });

    test('the dice of a Trivial shows a face when it is thrown', async ({ page }) => {
        const { course } = await openPackage(page, 'game-trivial-walk');
        await course.locator('#inputjugador0').fill('Ana');
        await course.locator('#trivialStartGame-0').click();
        await course.locator('#trivialClickDado-0 .trivial-ManoDado').click();
        const dice = course.locator('#trivialPuntosDado-0');
        await expect(dice).toBeVisible();
        await expect.poll(() => hasItsPicture(dice)).toBe(true);
    });

    test("a game's fullscreen button puts the game in fullscreen", async ({ page }) => {
        const { course } = await openPackage(page, 'game-mapa-video');
        await course.locator('#mapaLinkFullScreen-0').click();

        // The game fills the course page, and the course frame the screen.
        await expect.poll(() => course.evaluate(() => document.fullscreenElement?.id)).toBe('mapaGameContainer-0');
        await expect.poll(() => page.evaluate(() => document.fullscreenElement?.id)).toBe('course');
        // The permission names every origin: the course document has none of its own to name.
        await expect(page.locator('#course')).toHaveAttribute('allow', /; fullscreen \*$/);
    });

    /** A lightbox opens an address it cannot show this way, and a map the link of a point. */
    test('a window that a script of the course opens on a press is opened by the viewer', async ({ page }) => {
        const elsewhere = 'https://example.org/elsewhere';
        await page.context().route(elsewhere, route => route.fulfill({ contentType: 'text/html', body: 'elsewhere' }));
        const reader = await openPackage(page, 'lightbox-media');
        await reader.course.evaluate(address => {
            const button = document.body.appendChild(document.createElement('button'));
            button.id = 'opens';
            button.textContent = 'Elsewhere';
            button.style.cssText = 'position:fixed;left:8px;top:8px;z-index:99999';
            button.addEventListener('click', () => window.open(address));
        }, elsewhere);

        const [popup] = await Promise.all([page.waitForEvent('popup', { timeout: 10000 }), reader.clickAt('#opens')]);

        await popup.waitForURL(elsewhere);
        expect(await popup.evaluate(() => window.opener === null)).toBe(true);
    });

    test('resolves a packaged video, XHTML and query-only links in the current isolated course', async ({ page }) => {
        await exportedEarlier(page, files => {
            const links =
                '<a id="media-link" target="_blank" href="content/resources/demo.mp4">Video</a>' +
                '<a id="page-link" href="lesson.xhtml?q=one#part">Lesson</a>';
            files['index.html'] = strToU8(strFromU8(files['index.html']).replace(/<body[^>]*>/i, body => body + links));
            files['content/resources/demo.mp4'] = strToU8('attachment');
            files['lesson.xhtml'] = strToU8(
                '<html><head></head><body><a id="part" href="?q=two">Search</a></body></html>',
            );
        });
        const { course } = await openPackage(page, PAGES);
        const [file] = await Promise.all([page.waitForEvent('download'), course.locator('#media-link').click()]);
        expect(file.suggestedFilename()).toBe('demo.mp4');
        await course.locator('#page-link').click();
        await expect(course.locator('#part')).toBeVisible();
        expect(await course.evaluate(() => location.search + location.hash)).toBe('?q=one#part');
        await course.locator('#part').click();
        await expect.poll(() => course.evaluate(() => location.search).catch(() => '')).toBe('?q=two');
        expect(await course.evaluate(() => window.origin)).toBe('null');
    });

    test('a link that opens a picture of the package in a new window downloads it', async ({ page }) => {
        await installProvider(page, { autoplay: true });
        const reader = await openPackage(page, 'interactive-video-youtube');
        const { course } = reader;
        await playerIsBuilt(course);
        await reader.clickAt('#start-link');
        const player = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);

        // The picture slide is the second one, at second 6.
        await playTo(course, player, { index: 1, second: 6 });
        const link = course.locator('#activity-slide a[target="_blank"]');
        await expect(link).toHaveText('New Window');
        await expect(link).toHaveAttribute('href', /^blob:/);

        // The sandbox opens no window: the viewer hands the file over under its own name.
        const [download] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), link.click()]);
        expect(download.suggestedFilename()).toBe('rabbit.png');
        expect(page.context().pages()).toHaveLength(1);
    });
});
