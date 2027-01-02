import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';

import { DEMO, FILM, INLINE_PLAYER, INLINE_PLAYER_FRAME, viewerBuild } from '../helpers/opaque-reader';
import {
    apart,
    callsOf,
    commandsOf,
    failWith,
    installProvider,
    playerOf,
    report,
    scriptedPlayerFrame,
} from '../helpers/scripted-video-provider';

/** Kept in step with `scripts/external-media/sources.ts`. */
const ARTIFACT_NAMES = {
    child: 'exe-external-media-child.min.js',
    host: 'exe-external-media-host.min.js',
} as const;

/**
 * The distributable artifacts are what a host vendors, so they — not the sources they were
 * built from — are what has to work. Minification, concatenation order, the classic-script
 * contract, the private `MessagePort` and the sandbox flags only meet in a real engine.
 *
 * Content a host does not trust is framed sandboxed and without an origin, where no
 * provider's player works. The child half replaces each external embed with a box that
 * holds a link, which works anywhere, and a button that asks the page framing it to show
 * the thing. The host half answers, and only for what its policy allows: in the place the
 * content has for the video, where the frame was attached for that, and otherwise in one
 * panel beside the content. A video an activity drives has such a place too, the element the
 * activity hands over, and the two halves keep the player over it.
 *
 * The artifacts are built into a temp directory by this spec, so it never depends on
 * whether someone remembered to run the build first. The provider is scripted: nothing
 * here leaves the machine.
 */

/** A video that plays in the player its publisher configured, which the address names. */
const DAILYMOTION = 'https://geo.dailymotion.com/player/xtv3w.html?video=xc7eaxq';
const SANDBOX = 'allow-scripts allow-forms allow-downloads';

/**
 * What an author pastes: a provider's embed, one no provider of ours covers, and Canva's
 * responsive snippet — a zero-height box that reserves space with padding and clips, with
 * the iframe positioned over it. The last button is what an iDevice with no place for its
 * video does: ask for one it will drive itself.
 */
const CONTENT = `<!doctype html><meta charset="utf-8"><title>Content</title><body>
<iframe id="yt" title="A film" src="https://www.youtube.com/embed/${FILM}?start=12" width="480" height="270"></iframe>
<iframe id="other" src="https://padlet.com/embed/abc" width="300" height="200"></iframe>
<div id="canva" style="position:relative;width:400px;height:0;padding-top:50%;overflow:hidden">
<iframe style="position:absolute;width:100%;height:100%;top:0;left:0;border:0" src="https://www.canva.com/design/DAG/view?embed"></iframe>
</div>
<button id="ask" type="button">Ask for a video to drive</button>
<output id="heard"></output>
<script src="./${ARTIFACT_NAMES.child}"></script>
<script>
document.getElementById('ask').addEventListener('click', async () => {
    const heard = document.getElementById('heard');
    const media = await window.exeExternalMediaChild.media.openMedia({ provider: 'youtube', videoId: '${FILM}', start: 3 });
    if (!media) { heard.textContent = 'no host'; return; }
    for (const name of ['ready', 'timeupdate', 'closed', 'error']) {
        media.on(name, payload => { heard.textContent += name + (payload && payload.currentTime ? ':' + payload.currentTime : '') + ' '; });
    }
    window.pauseIt = () => media.pause();
});
</script>
</body>`;

/**
 * What an iDevice with a video area does: it hands the area to the child and drives the
 * player it is given. Around the area is what a page does to one: a stage that clips it, a
 * button painted over a corner of it, and a see-through layer that keeps the pointer off it.
 * Under it, two embeds an author wrote.
 */
const ACTIVITY = `<!doctype html><meta charset="utf-8"><title>Activity</title><body style="margin:0">
<div id="stage" style="position:relative;width:440px;height:300px;overflow:hidden">
<div id="area" style="position:absolute;left:20px;top:20px;width:400px;height:225px"></div>
<button id="over" type="button" hidden style="position:absolute;left:340px;top:30px;width:70px;height:40px;background:#fff" onclick="this.textContent += '!'">Close</button>
<div id="veil" hidden style="position:absolute;left:0;top:0;width:100%;height:100%;opacity:0.00001" onclick="this.textContent += '!'"></div>
</div>
<button id="drive" type="button">Play the video of the activity</button>
<output id="heard"></output>
<p><iframe id="film" title="A film" src="https://www.youtube.com/embed/${FILM}" width="320" height="180"></iframe></p>
<p><iframe id="card" title="A test card" src="${DAILYMOTION}" width="320" height="180"></iframe></p>
<p style="height:900px">Text below, tall enough for the page to scroll.</p>
<script src="./${ARTIFACT_NAMES.child}"></script>
<script>
document.getElementById('drive').addEventListener('click', async () => {
    const heard = document.getElementById('heard');
    const media = window.media = await window.exeExternalMediaChild.media.openMedia({
        provider: 'youtube', videoId: '${FILM}', autoplay: true, controls: false,
        element: document.getElementById('area'),
    });
    media.on('ready', () => { heard.textContent += media.inline ? 'in-place ' : 'beside '; });
    media.on('timeupdate', payload => { heard.textContent += 'at:' + payload.currentTime + ' '; });
    media.on('closed', () => { heard.textContent += 'closed '; });
});
</script>
</body>`;

/**
 * A content script from before a video an activity drives had a place: when it is told to,
 * it announces itself as the child does. It keeps what the host says it takes, and sends
 * what the test tells it to.
 */
const EARLIER_CONTENT = `<!doctype html><meta charset="utf-8"><title>Earlier content</title><body style="margin:0">
<script>
window.heard = [];
addEventListener('message', event => {
    if (event.source !== parent || !event.data || event.data.action !== 'welcome') return;
    const port = event.ports[0];
    window.capabilities = event.data.capabilities;
    port.onmessage = message => window.heard.push(message.data);
    window.say = command => port.postMessage({ type: 'exe-media', v: 1, ...command });
});
window.announce = () =>
    parent.postMessage({ type: 'exe-media', v: 1, action: 'hello', helloId: 'earlier', loaded: true }, '*');
</script>
</body>`;

/**
 * A host from before a video an activity drives had a place: it says it takes a rectangle
 * for an embed nobody drives, and no more. It shows nothing: it keeps what it is sent, and
 * says each video is ready without saying where.
 */
const EARLIER_HOST = `<script>
window.sent = [];
addEventListener('message', event => {
    const content = document.getElementById('content').contentWindow;
    if (event.source !== content || !event.data || event.data.action !== 'hello') return;
    const channel = new MessageChannel();
    channel.port1.onmessage = ({ data }) => {
        // As it arrived, less what was sent as undefined.
        window.sent.push(JSON.parse(JSON.stringify(data)));
        if (data.action !== 'open') return;
        channel.port1.postMessage({ type: 'exe-media', v: 1, action: 'ready', playbackId: data.playbackId });
    };
    content.postMessage(
        { type: 'exe-media', v: 1, action: 'welcome', helloId: event.data.helloId, capabilities: ['inline-slot-v1'] },
        '*',
        [channel.port2],
    );
});
</script>`;

const INLINE_HOST = `{ panel: document.getElementById('media'), inline: true, policy: { strict: true } }`;

const hostPage = (options: {
    host?: string;
    container?: boolean;
    sandbox?: string;
    content?: string;
    script?: string;
}) =>
    `<!doctype html><meta charset="utf-8"><title>Host</title>
<style>#layout{display:flex;gap:12px}#content{width:540px;height:700px;border:1px solid #888}#media{flex:1}</style>
<body><div id="layout">
<iframe id="content" title="Content" sandbox="${options.sandbox ?? SANDBOX}" src="./${options.content ?? 'content'}.framed.html"></iframe>
${options.container === false ? '' : '<div id="media"></div>'}
</div>
${options.script ?? ''}
${
    options.host === undefined
        ? ''
        : `<script src="./${ARTIFACT_NAMES.host}"></script>
<script>window.exeExternalMediaHost.attach(document.getElementById('content'), ${options.host});</script>`
}
</body>`;

const PAGES: Record<string, string> = {
    'content.html': CONTENT,
    'reference.html': '<p>External reference</p>',
    // The same page as a host serves it to its frame: see the server below.
    'content.framed.html': CONTENT,
    'next.framed.html': `<script src="./${ARTIFACT_NAMES.child}"></script><p id="next">Next</p>`,
    'downloads.html': hostPage({
        host: `{ inline: true, download: () => document.getElementById('original') }`,
        content: 'download',
    }).replace('<body>', '<body><button id="original" onclick="this.textContent += 1">Original</button>'),
    'download.framed.html': `<script src="./${ARTIFACT_NAMES.child}"></script>
        <script>window.downloadElpx = () => document.title = 'Rebuilt';</script>
        <button id="course" onclick="downloadElpx()">Download</button>`,
    // A top-level page in an opaque origin, the way a platform serves a package in its own tab.
    'content.sandboxed.html': CONTENT,
    'host.html': hostPage({ host: `{ panel: document.getElementById('media') }` }),
    'host-inline.html': hostPage({ host: INLINE_HOST }),
    'activity.framed.html': ACTIVITY,
    'activity.html': hostPage({ host: INLINE_HOST, content: 'activity' }),
    'activity-earlier-host.html': hostPage({ script: EARLIER_HOST, content: 'activity' }),
    'earlier.framed.html': EARLIER_CONTENT,
    'earlier.html': hostPage({ host: INLINE_HOST, content: 'earlier' }),
    'earlier-beside.html': hostPage({ host: `{ panel: document.getElementById('media') }`, content: 'earlier' }),
    'host-strict.html': hostPage({
        host: `{ panel: document.getElementById('media'), policy: { strict: true, allowlist: ['www.youtube-nocookie.com'] } }`,
    }),
    'host-floating.html': hostPage({ host: '{}', container: false }),
    'nohost.html': hostPage({}),
};

let dir: string;
let server: Server;
let base: string;

test.beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'exe-external-media-dist-'));
    if (process.env.E2E_EXTERNAL_MEDIA_DIST) {
        // Another build, named as helpers/opaque-reader.ts says: this spec against an earlier one.
        const built = viewerBuild();
        for (const half of ['child', 'host'] as const) copyFileSync(built[half], join(dir, ARTIFACT_NAMES[half]));
    } else {
        // The real build command, so this covers the entry point a developer and CI run.
        execFileSync('bun', ['scripts/build-external-media.ts', '--out', dir], {
            cwd: join(__dirname, '../../../..'),
            stdio: 'pipe',
        });
    }
    for (const [name, html] of Object.entries(PAGES)) writeFileSync(join(dir, name), html);

    // Over HTTP, not `file://`: a sandboxed frame cannot load local scripts at all there,
    // and a child that never ran proves nothing.
    const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript' };
    server = createServer((request, response) => {
        const path = join(dir, decodeURIComponent((request.url ?? '/').split('?')[0]));
        if (!path.startsWith(dir) || !existsSync(path)) {
            response.writeHead(404).end('not found');
            return;
        }
        const headers: Record<string, string> = { 'Content-Type': types[extname(path)] ?? 'application/octet-stream' };
        // What a host sends with a package's pages. Without `frame-src` the browser asks each
        // provider for its frame before any script can take the frame away.
        if (path.endsWith('.framed.html')) headers['Content-Security-Policy'] = "frame-src 'self'";
        if (path.endsWith('.sandboxed.html')) {
            headers['Content-Security-Policy'] = `sandbox ${SANDBOX}; frame-src 'self'`;
        }
        response.writeHead(200, headers).end(readFileSync(path));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

test.afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
});

const content = (page: Page) => page.frameLocator('#content');
const facade = (page: Page, index: number) => content(page).locator('[data-exe-embed-facade]').nth(index);
const player = (page: Page) => page.locator('.exe-media-panel iframe');

/**
 * Who the trusted page finds at a point of an element of the content: the content frame, the
 * player over it, or something else of the page's.
 * @param at where in the element, as shares of its width and height
 */
async function topAt(page: Page, element: Locator, at = { x: 0.5, y: 0.5 }) {
    const box = await element.boundingBox();
    if (!box) throw new Error('the element has no box');
    const point = { x: box.x + box.width * at.x, y: box.y + box.height * at.y };
    const found = await page.evaluate(
        ([{ x, y }, inline]) => {
            const top = document.elementFromPoint(x, y);
            return top?.id === 'content' ? 'content' : top?.closest(inline) ? 'player' : 'page';
        },
        [point, INLINE_PLAYER] as const,
    );
    return { ...point, found };
}

/** Everything that tried to leave for somewhere other than this harness. */
function outside(page: Page): string[] {
    const seen: string[] = [];
    page.on('request', request => {
        if (!request.url().startsWith(base)) seen.push(request.url());
    });
    return seen;
}

test('an HTTP course passes progress on a local link and consumes the handoff', async ({ page }) => {
    await page.goto(`${base}/host-inline.html`);
    const course = content(page);
    await course.locator('body').evaluate(body => {
        localStorage.setItem('dataEvaluation-1', '7');
        sessionStorage.setItem('tab', 'one');
        const link = document.createElement('a');
        link.id = 'next-page';
        link.href = './next.framed.html';
        link.textContent = 'Next page';
        body.prepend(link);
    });
    expect(await course.locator('body').evaluate(() => window.name)).toBe('');
    await course.locator('#next-page').click();
    expect(
        await course
            .locator('#next')
            .evaluate(() => [
                window.origin,
                window.name,
                localStorage.getItem('dataEvaluation-1'),
                sessionStorage.getItem('tab'),
            ]),
    ).toEqual(['null', '', '7', 'one']);
    await course.locator('#next').evaluate(node => {
        node.innerHTML = '<a href="?q=word">Search result</a>';
        node.addEventListener('click', () => localStorage.setItem('dataEvaluation-1', '8'));
    });
    await course.getByRole('link', { name: 'Search result' }).click();
    await expect(course.locator('#next')).toHaveText('Next');
    expect(
        await course
            .locator('#next')
            .evaluate(() => [location.search, window.name, localStorage.getItem('dataEvaluation-1')]),
    ).toEqual(['?q=word', '', '8']);
});

test('the package button uses the original offered by its own viewer once', async ({ page }) => {
    await page.goto(`${base}/downloads.html`);
    await content(page).locator('#course').click();
    await expect(page.locator('#original')).toHaveText('Original1');
    expect(
        await content(page)
            .locator('body')
            .evaluate(() => document.title),
    ).not.toBe('Rebuilt');
});

test('a package cannot open windows, but a reader can follow a web link', async ({ page, context }) => {
    await page.goto(`${base}/host-inline.html`);
    const body = content(page).locator('body');
    await body.evaluate(node => {
        const link = document.createElement('a');
        link.id = 'external-link';
        link.target = '_blank';
        link.href = './reference.html';
        link.textContent = 'Read more';
        node.prepend(link);
    });
    const blocked = await body.evaluate(() => {
        try {
            return window.open('about:blank') === null;
        } catch (error) {
            // Firefox raises InvalidAccessError for a sandboxed window.open.
            return error instanceof DOMException && ['InvalidAccessError', 'SecurityError'].includes(error.name);
        }
    });
    expect(blocked).toBe(true);
    const link = content(page).locator('#external-link');
    await link.evaluate(node => (node as HTMLAnchorElement).click());
    const opened = context.waitForEvent('page');
    await link.click();
    const tab = await opened;
    await expect(tab).toHaveURL(`${base}/reference.html`);
    expect(await tab.evaluate(() => [window.opener, document.referrer])).toEqual([null, '']);
    await tab.close();
    expect(context.pages()).toEqual([page]);
});

test('the trusted player follows the slot and is clipped to the content frame', async ({ page }) => {
    await installProvider(page);
    await page.goto(`${base}/host-inline.html`);
    const host = page.locator('#content');
    const box = facade(page, 0);
    const panel = page.locator(INLINE_PLAYER);
    await host.evaluate(node => {
        node.style.height = '320px';
    });
    // A site-wide dark background on divs must not cover the course around the video.
    await page.addStyleTag({ content: '.exe-media-clip { background: #282828 !important }' });
    const bounds = await host.boundingBox();
    const corner = { x: bounds!.x + 4, y: bounds!.y + 4, width: 3, height: 3 };
    const before = await page.screenshot({ clip: corner });
    await box.locator('button').click();
    const provider = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
    await expect(box).toHaveAttribute('data-exe-embed-facade', 'open');
    await expect(panel.locator('.exe-media-panel__bar')).toHaveCount(0);
    expect(await page.screenshot({ clip: corner })).toEqual(before);
    const distance = () => apart(page.locator(INLINE_PLAYER), box);
    await expect.poll(distance).toBeLessThan(1.5);
    await failWith(provider, 150);
    await expect(panel.locator('.exe-media-panel__link')).toHaveAttribute(
        'href',
        `https://www.youtube.com/watch?v=${FILM}`,
    );
    await expect(panel.locator('.exe-media-panel__close')).toBeVisible();
    await report(provider, { playerState: 1 });
    await expect(panel.locator('.exe-media-panel__bar')).toHaveCount(0);
    await box.evaluate(node => node.ownerDocument.defaultView?.scrollTo(0, 100));
    await expect.poll(distance).toBeLessThan(1.5);
    await host.evaluate(node => {
        node.style.width = '350px';
    });
    await expect.poll(distance).toBeLessThan(1.5);
    // Even a very large rectangle cannot take input outside the trusted frame. It is put over
    // the rest of the content: a player goes unseen while the page paints something over its middle.
    await box.evaluate(node => {
        node.style.cssText = 'position:fixed;z-index:1;left:-100px;top:-100px;width:2000px;height:1200px';
    });
    await expect.poll(distance).toBeLessThan(1.5);
    expect(
        await host.evaluate(node => {
            const { right, top } = node.getBoundingClientRect();
            return document.elementFromPoint(right + 5, top + 50)?.closest('.exe-media-clip') === null;
        }),
    ).toBe(true);
    await box.evaluate(node => {
        node.remove();
    });
    await expect(player(page)).toHaveCount(0);
    await expect(page.locator('.exe-media-clip')).toHaveCount(0);
});

/** What the activity's page keeps of the video it asked for. */
interface Driven {
    media: { load(videoId: string, start?: number): boolean; pause(): void };
}

/** Start the activity's video with a real click, and take the player the host mounted for it. */
async function drive(page: Page) {
    await content(page).locator('#drive').click();
    return scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
}

test('a video an activity drives plays in the area the activity gave it, and goes where the area goes', async ({
    page,
}) => {
    const provider = await installProvider(page, { autoplay: true });
    await page.goto(`${base}/activity.html`);
    const area = content(page).locator('#area');
    const heard = content(page).locator('#heard');

    const frame = await drive(page);

    // The picture alone, started for the activity, and the activity is told it is in its page.
    expect(await playerOf(frame)).toMatchObject({ videoId: FILM, autoplay: '1', controls: '0' });
    expect(new URL(frame.url()).searchParams.get('disablekb')).toBe('1');
    await expect(heard).toContainText('in-place');
    await expect.poll(() => apart(page.locator(INLINE_PLAYER), area)).toBeLessThan(1.5);
    // Nothing of the host's own round it, nothing beside the content, nothing written in the area.
    await expect(page.locator('.exe-media-panel__bar, .exe-media-float')).toHaveCount(0);
    await expect(page.locator('#media')).toBeEmpty();
    await expect(area).toBeEmpty();

    await area.evaluate(node => {
        node.style.left = '0px';
        node.style.top = '60px';
    });
    await expect.poll(() => apart(page.locator(INLINE_PLAYER), area)).toBeLessThan(1.5);
    await area.evaluate(node => node.ownerDocument.defaultView?.scrollTo(0, 40));
    await expect.poll(() => apart(page.locator(INLINE_PLAYER), area)).toBeLessThan(1.5);

    // It is the activity's to drive, as it is in a panel.
    await report(frame, { currentTime: 4.5, duration: 60, playerState: 1 });
    await expect(heard).toContainText('at:4.5');
    await area.evaluate(() => (window as never as Driven).media.pause());
    await expect.poll(() => commandsOf(frame)).toContain('pauseVideo');
    expect(provider.playerLoads).toHaveLength(1);

    // The area leaves the page, and the player with it.
    await area.evaluate(node => node.remove());
    await expect(page.locator('.exe-media-clip')).toHaveCount(0);
    await expect(heard).toContainText('closed');
});

test('the player shows what the page leaves in view of the area, and takes the pointer only there', async ({
    page,
}) => {
    const provider = await installProvider(page, { autoplay: true });
    await page.goto(`${base}/activity.html`);
    const course = content(page);
    const area = course.locator('#area');
    const inline = page.locator(INLINE_PLAYER);
    /** Where in the area the page's button is painted. */
    const corner = { x: 0.89, y: 0.13 };
    const found = async (at?: { x: number; y: number }) => (await topAt(page, area, at)).found;

    const frame = await drive(page);
    await expect.poll(() => apart(page.locator(INLINE_PLAYER), area)).toBeLessThan(1.5);
    await expect.poll(() => found()).toBe('player');
    expect(await found(corner)).toBe('player');

    // Moved down, the stage cuts off the bottom third of the area. What is cut off of the
    // player is neither painted nor pressed, and the rest of it is.
    await area.evaluate(node => {
        node.style.top = '150px';
    });
    await expect.poll(() => found({ x: 0.5, y: 0.9 })).toBe('content');
    await expect.poll(() => apart(page.locator(INLINE_PLAYER), area)).toBeLessThan(1.5);
    expect(await found({ x: 0.5, y: 0.3 })).toBe('player');
    await area.evaluate(node => {
        node.style.top = '20px';
    });
    // The player trails the area by a frame or two. Until it is back over it, a point of the
    // area is the player's or the content's for where the player was.
    await expect.poll(() => apart(page.locator(INLINE_PLAYER), area)).toBeLessThan(1.5);
    await expect.poll(() => found({ x: 0.5, y: 0.9 })).toBe('player');

    // A button the page paints over a corner is cut out of the player: a real click is the button's.
    const over = course.locator('#over');
    await over.evaluate(node => node.removeAttribute('hidden'));
    await expect.poll(() => found(corner)).toBe('content');
    const press = await topAt(page, area, corner);
    await page.mouse.click(press.x, press.y);
    await expect(over).toHaveText('Close!');
    expect(await found()).toBe('player');
    await over.evaluate(node => node.setAttribute('hidden', ''));
    await expect.poll(() => found(corner)).toBe('player');

    // So is a button fixed to the window, in a box that has no height because of it, as the
    // page buttons of a theme are.
    await area.evaluate(node => {
        const { right, top } = node.getBoundingClientRect();
        const place = `position:fixed;left:${right - 70}px;top:${top + 10}px;width:60px;height:40px`;
        node.ownerDocument.body.insertAdjacentHTML('beforeend', `<div><button id="fixed" style="${place}">Next`);
    });
    await expect.poll(() => found(corner)).toBe('content');
    await course.locator('#fixed').evaluate(node => node.parentElement?.remove());
    await expect.poll(() => found(corner)).toBe('player');

    // And one of them that only reaches a little way over an edge of the area, as they do
    // beside a video the page was scrolled under: that strip of the button is the button's.
    const strip = { x: 0.0125, y: 0.13 };
    await area.evaluate(node => {
        const { left, top } = node.getBoundingClientRect();
        const place = `position:fixed;left:${left - 30}px;top:${top + 10}px;width:40px;height:40px`;
        node.ownerDocument.body.insertAdjacentHTML('beforeend', `<div><button id="fixed" style="${place}">Next`);
    });
    await expect.poll(() => found(strip)).toBe('content');
    await course.locator('#fixed').evaluate(node => node.parentElement?.remove());
    await expect.poll(() => found(strip)).toBe('player');

    // A see-through layer over the area keeps the pointer and the keyboard for the page. The picture stays.
    const veil = course.locator('#veil');
    await veil.evaluate(node => node.removeAttribute('hidden'));
    await expect.poll(() => found()).toBe('content');
    const centre = await topAt(page, area);
    await page.mouse.click(centre.x, centre.y);
    await expect(veil).toHaveText('!');
    await expect(inline).toHaveCSS('opacity', '1');
    await expect(page.locator(INLINE_PLAYER_FRAME)).toHaveAttribute('tabindex', '-1');
    await veil.evaluate(node => node.setAttribute('hidden', ''));
    await expect.poll(() => found()).toBe('player');
    await expect(page.locator(INLINE_PLAYER_FRAME)).not.toHaveAttribute('tabindex');

    // The activity hides its area: nothing is shown or reached, and the video goes on playing.
    await area.evaluate(node => {
        node.style.display = 'none';
    });
    await expect(inline).toHaveCSS('opacity', '0');
    await expect(inline).toHaveAttribute('inert', '');
    expect((await topAt(page, course.locator('#stage'))).found).toBe('content');
    await report(frame, { currentTime: 7, duration: 60, playerState: 1 });
    await expect(course.locator('#heard')).toContainText('at:7');
    await expect(course.locator('#heard')).not.toContainText('closed');

    // Shown again, it is the player that was there.
    await area.evaluate(node => {
        node.style.display = '';
    });
    await expect(inline).toHaveCSS('opacity', '1');
    await expect.poll(() => found()).toBe('player');
    expect(frame.isDetached()).toBe(false);
    expect(provider.playerLoads).toHaveLength(1);
});

/**
 * The player is a box of the trusted page, laid over the content frame. The page lays its
 * frame out as it likes, and none of that tells the player anything.
 */
test('the player stays over the area whatever the page does to its content frame', async ({ page }) => {
    await installProvider(page, { autoplay: true });
    await page.goto(`${base}/activity.html`);
    const area = content(page).locator('#area');
    const clip = page.locator('.exe-media-clip');
    const style = (css: string) =>
        page.locator('#content').evaluate((node, text) => {
            node.style.cssText = text;
        }, css);
    const over = () => expect.poll(() => apart(page.locator(INLINE_PLAYER), area)).toBeLessThan(1.5);
    await drive(page);
    await over();

    // The course is drawn inside the frame's border and its padding.
    await style('border:14px solid #888;padding:22px 26px');
    await over();

    // The frame is pushed aside, and neither it nor what it is in changes size.
    await page.locator('#layout').evaluate(node => node.insertAdjacentHTML('afterbegin', '<p style="flex:0 0 90px">'));
    await over();

    // A frame with a level of its own is not painted over its player.
    await style('position:relative;z-index:2');
    await over();
    expect((await topAt(page, area)).found).toBe('player');

    // A frame fixed to the window stays there when the page scrolls, and its player with it.
    await style('position:fixed;left:16px;top:36px');
    await page.evaluate(() => {
        document.body.style.height = '3000px';
        scrollTo(0, 200);
    });
    await over();

    // Hidden by the page, the course does not leave its video behind.
    await style('visibility:hidden');
    await expect(clip).toHaveCSS('visibility', 'hidden');
    await style('opacity:0');
    await expect(clip).toHaveCSS('opacity', '0');
    await style('');
    await page.evaluate(() => scrollTo(0, 0));
    await over();
    expect((await topAt(page, area)).found).toBe('player');

    // A frame the page moves and scales with a transform of its own takes its player along.
    await style('transform:translate(40px, 30px) scale(0.8);transform-origin:10% 20%');
    await over();

    // A level does nothing to a frame that is neither positioned nor an item of a flex
    // container, and the player takes none from it: a bar the page keeps over the course
    // stays over the video too.
    const under = { x: 0.5, y: 0.1 };
    const painted = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => setTimeout(done))));
    await page.locator('#layout').evaluate(node => {
        node.style.display = 'block';
        const bar = '<div style="position:fixed;z-index:10;left:0;top:0;width:100%;height:100px;background:#246">';
        node.insertAdjacentHTML('beforebegin', bar);
    });
    await style('z-index:20');
    await over();
    await painted();
    expect((await topAt(page, area, under)).found).toBe('page');
    // Positioned, the frame is over the bar, and so is its player.
    await style('position:relative;z-index:20');
    await expect.poll(async () => (await topAt(page, area, under)).found).toBe('player');
});

test('the next video of an activity is loaded into the player that is mounted', async ({ page }) => {
    const provider = await installProvider(page, { autoplay: true });
    await page.goto(`${base}/activity.html`);
    const course = content(page);
    const frame = await drive(page);
    await expect.poll(() => apart(page.locator(INLINE_PLAYER), course.locator('#area'))).toBeLessThan(1.5);

    const loaded = await course
        .locator('body')
        .evaluate((_, video) => (window as never as Driven).media.load(video, 30), DEMO);

    expect(loaded).toBe(true);
    await expect.poll(() => callsOf(frame)).toContainEqual({ name: 'loadVideoById', args: [DEMO, 30] });
    expect(await playerOf(frame)).toMatchObject({ videoId: DEMO });
    // What the activity hears from then on is the new video.
    await report(frame, { playerState: 1 });
    await report(frame, { currentTime: 31, duration: 600 });
    await expect(course.locator('#heard')).toContainText('at:31');
    // The same provider frame, where it was: the provider was asked for one page.
    await expect(page.locator(INLINE_PLAYER_FRAME)).toHaveCount(1);
    expect(frame.isDetached()).toBe(false);
    expect(await apart(page.locator(INLINE_PLAYER), course.locator('#area'))).toBeLessThan(1.5);
    expect(provider.playerLoads).toHaveLength(1);
});

test('the player a Dailymotion address names has a Play button, and is mounted as the address was written', async ({
    page,
}) => {
    const requests = outside(page);
    const provider = await installProvider(page);
    await page.goto(`${base}/activity.html`);
    const box = facade(page, 1);

    // A provider this host knows: a button to play it, and its name where a link would be.
    await expect(box.locator('button')).toHaveText('Play');
    await expect(box).toContainText('geo.dailymotion.com');
    await expect(box.locator('a')).toHaveCount(0);
    expect(requests).toEqual([]);

    await box.locator('button').click();

    // Shown by a host that shows registry providers only, in the publisher's own player.
    const frame = await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
    expect(frame.url()).toBe(DAILYMOTION);
    await expect(box).toHaveAttribute('data-exe-embed-facade', 'open');
    await expect.poll(() => apart(page.locator(INLINE_PLAYER), box)).toBeLessThan(1.5);
    expect(provider.playerLoads).toEqual([DAILYMOTION]);
});

/** What the page of the earlier content script keeps. */
interface Earlier {
    capabilities: unknown;
    heard: Record<string, unknown>[];
    announce(): void;
    say(command: object): void;
}

/** Have the earlier content announce itself to the page that frames it, and wait to be answered. */
async function earlier(page: Page) {
    const body = content(page).locator('body');
    const capabilities = () => body.evaluate(() => (window as never as Earlier).capabilities);
    await body.evaluate(() => (window as never as Earlier).announce());
    await expect.poll(capabilities).toBeDefined();
    return {
        capabilities: await capabilities(),
        heard: () => body.evaluate(() => (window as never as Earlier).heard),
        say: (command: object) => body.evaluate((_, message) => (window as never as Earlier).say(message), command),
    };
}

test('a host that keeps videos in place says it takes both forms of a place, and one that does not says neither', async ({
    page,
}) => {
    await page.goto(`${base}/earlier.html`);
    expect((await earlier(page)).capabilities).toEqual(['inline-slot-v1', 'inline-slot-v2']);

    await page.goto(`${base}/earlier-beside.html`);
    expect((await earlier(page)).capabilities).toEqual([]);
});

test('content from before a driven video had a place is shown as it was: beside it, and an embed in its rectangle', async ({
    page,
}) => {
    await installProvider(page, { autoplay: true });
    await page.goto(`${base}/earlier.html`);
    const { heard, say } = await earlier(page);
    /** Where the host has its inline player, in the content's own viewport. */
    const placed = () =>
        page.evaluate(selector => {
            const mount = document.querySelector(selector);
            const frame = document.getElementById('content');
            if (!mount || !frame) return null;
            const at = mount.getBoundingClientRect();
            const from = frame.getBoundingClientRect();
            return {
                left: at.left - from.left - frame.clientLeft,
                top: at.top - from.top - frame.clientTop,
                width: at.width,
                height: at.height,
            };
        }, INLINE_PLAYER);

    // A video an activity drives was asked for with no place: it is in the panel, and not said to be in the page.
    await say({ action: 'open', provider: 'youtube', videoId: FILM, autoplay: true, playbackId: 'p1' });
    await scriptedPlayerFrame(page, '#media .exe-media-panel iframe');
    await expect(page.locator(INLINE_PLAYER)).toHaveCount(0);
    await expect.poll(heard).toContainEqual(expect.objectContaining({ action: 'ready', playbackId: 'p1' }));
    expect((await heard()).find(event => event.action === 'ready')).not.toHaveProperty('inline');

    // An embed nobody drives was asked for with its rectangle, and moved with a rectangle and nothing else.
    const slot = { left: 20, top: 30, width: 320, height: 180 };
    await say({
        action: 'open',
        provider: 'youtube',
        videoId: FILM,
        passive: true,
        autoplay: true,
        slot,
        playbackId: 'p2',
    });
    await scriptedPlayerFrame(page, INLINE_PLAYER_FRAME);
    await expect(page.locator('#media')).toBeEmpty();
    await expect.poll(placed).toEqual(slot);
    await say({ action: 'place', slot: { ...slot, top: 90 }, playbackId: 'p2' });
    await expect.poll(placed).toEqual({ ...slot, top: 90 });
    await expect(page.locator(INLINE_PLAYER)).toHaveCSS('opacity', '1');
});

test('a host from before a driven video had a place is sent what it was always sent', async ({ page }) => {
    await page.goto(`${base}/activity-earlier-host.html`);
    const course = content(page);
    const sent = (action: string) =>
        page.evaluate(
            name =>
                (window as never as { sent: Record<string, unknown>[] }).sent.filter(
                    command => command.action === name,
                ),
            action,
        );
    const envelope = { type: 'exe-media', v: 1, playbackId: expect.any(String) };
    const rectangle = { left: expect.any(Number), top: expect.any(Number), width: 320, height: 180 };

    // The activity's video: no place, no word of its controls, and the activity knows it is not in its page.
    await course.locator('#drive').click();
    await expect(course.locator('#heard')).toHaveText('beside ');
    expect(await sent('open')).toEqual([
        { ...envelope, action: 'open', provider: 'youtube', videoId: FILM, autoplay: true },
    ]);
    // Another video is not this host's to put in a player: the activity is told to open it.
    const loaded = await course
        .locator('body')
        .evaluate((_, video) => (window as never as Driven).media.load(video, 30), DEMO);
    expect(loaded).toBe(false);

    // An embed the learner starts: its rectangle, and a rectangle and nothing else when it moves.
    await facade(page, 0).locator('button').click();
    await expect(facade(page, 0)).toHaveAttribute('data-exe-embed-facade', 'open');
    expect((await sent('open'))[1]).toEqual({
        ...envelope,
        action: 'open',
        provider: 'youtube',
        videoId: FILM,
        passive: true,
        autoplay: true,
        slot: rectangle,
    });
    await course.locator('body').evaluate(() => window.scrollTo(0, 40));
    await expect.poll(async () => (await sent('place')).length).toBeGreaterThan(0);
    for (const place of await sent('place')) expect(place).toEqual({ ...envelope, action: 'place', slot: rectangle });

    // The player a Dailymotion address names: by its address, as a host that knows no players was asked.
    await facade(page, 1).locator('button').click();
    await expect(facade(page, 1)).toHaveAttribute('data-exe-embed-facade', 'open');
    expect((await sent('open'))[2]).toEqual({ ...envelope, action: 'open', url: DAILYMOTION });
    expect(await sent('load')).toEqual([]);
});

test('content that is not sandboxed keeps the embeds its author wrote', async ({ page }) => {
    await page.route('https://**', route => route.fulfill({ contentType: 'text/html', body: 'an embed' }));

    await page.goto(`${base}/content.html`);

    await expect(page.locator('iframe')).toHaveCount(3);
    await expect(page.locator('[data-exe-embed-facade]')).toHaveCount(0);
});

test('sandboxed content shows a box per embed, and asks nobody for anything', async ({ page }) => {
    const requests = outside(page);
    await installProvider(page);

    await page.goto(`${base}/host.html`);

    await expect(content(page).locator('[data-exe-embed-facade]')).toHaveCount(3);
    await expect(content(page).locator('iframe')).toHaveCount(0);
    await expect(facade(page, 0).locator('button')).toHaveAttribute('aria-label', 'Play: A film');
    // It says whose video it is. The link to the provider's page is the host's to offer.
    await expect(facade(page, 0)).toContainText('www.youtube.com');
    await expect(facade(page, 0).locator('a')).toHaveCount(0);
    await expect(facade(page, 1).locator('button')).toHaveText('View content from padlet.com');
    // The box takes the place the author gave the frame: its size, or the box it was laid over.
    expect(await facade(page, 0).boundingBox()).toMatchObject({ width: 480, height: 270 });
    expect(await facade(page, 2).boundingBox()).toEqual(await content(page).locator('#canva').boundingBox());
    await expect(player(page)).toHaveCount(0);
    expect(requests).toEqual([]);
});

test('the button plays it beside the content, sandboxed, from where the author said', async ({ page }) => {
    await installProvider(page);
    await page.goto(`${base}/host.html`);

    await facade(page, 0).locator('button').click();

    const frame = await scriptedPlayerFrame(page, '#media .exe-media-panel iframe');
    const src = new URL(frame.url());
    expect(src.origin + src.pathname).toBe(`https://www.youtube-nocookie.com/embed/${FILM}`);
    expect(src.searchParams.get('start')).toBe('12');
    await expect(player(page)).toHaveAttribute('sandbox', /^(?!.*allow-top-navigation)(?=.*allow-scripts).*$/);
    await expect(player(page)).toHaveAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    await expect(facade(page, 0)).toHaveAttribute('data-exe-embed-facade', 'open');
    // The link to the provider's page is here, on a page whose tabs are ordinary ones.
    await expect(page.locator('.exe-media-panel__link')).toHaveAttribute(
        'href',
        `https://www.youtube.com/watch?v=${FILM}`,
    );

    // Closed by the learner: the content hears of it, and the box offers it again.
    await page.locator('.exe-media-panel__close').click();
    await expect(player(page)).toHaveCount(0);
    await expect(facade(page, 0)).toHaveAttribute('data-exe-embed-facade', 'idle');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('content');
});

// A video with no place in the page is shown beside it, by a host that keeps videos in place too.
for (const host of ['host.html', 'host-inline.html']) {
    test(`content can drive the video it asked for, and hears only what the player says (${host})`, async ({
        page,
    }) => {
        await installProvider(page);
        await page.goto(`${base}/${host}`);

        await content(page).locator('#ask').click();
        const frame = await scriptedPlayerFrame(page, '#media .exe-media-panel iframe');
        await expect(page.locator(INLINE_PLAYER)).toHaveCount(0);
        expect(new URL(frame.url()).searchParams.get('start')).toBe('3');
        await report(frame, { currentTime: 4.5, duration: 60, playerState: 1 });
        await expect(content(page).locator('#heard')).toContainText('timeupdate:4.5');

        await content(page)
            .locator('body')
            .evaluate(() => (window as never as { pauseIt(): void }).pauseIt());
        await expect.poll(() => commandsOf(frame)).toContain('pauseVideo');

        await page.locator('.exe-media-panel__close').click();
        await expect(content(page).locator('#heard')).toContainText('closed');
    });
}

test('a host with a policy shows what it lists and leaves the rest a link', async ({ page }) => {
    const requests = outside(page);
    await installProvider(page);
    await page.goto(`${base}/host-strict.html`);

    await facade(page, 1).locator('button').click();

    await expect(facade(page, 1)).toHaveAttribute('data-exe-embed-facade', 'unavailable');
    await expect(facade(page, 1).locator('[role="status"]')).toHaveText(/cannot be shown here/);
    await expect(facade(page, 1).locator('a')).toHaveAttribute('href', 'https://padlet.com/embed/abc');
    await expect(player(page)).toHaveCount(0);
    expect(requests).toEqual([]);

    await facade(page, 0).locator('button').click();
    await scriptedPlayerFrame(page, '#media .exe-media-panel iframe');
});

test('a host with no place of its own shows it in a corner of the page', async ({ page }) => {
    await installProvider(page);
    await page.goto(`${base}/host-floating.html`);

    await facade(page, 0).locator('button').click();

    await scriptedPlayerFrame(page, '.exe-media-float .exe-media-panel iframe');
    await expect(page.locator('.exe-media-float')).toHaveCSS('position', 'fixed');
    // Beside the content, never over all of it: the page behind stays usable.
    await expect(content(page).locator('#ask')).toBeEnabled();
    await page.locator('.exe-media-panel__close').click();
    await expect(page.locator('.exe-media-float')).toHaveCount(0);
});

test('with no host to answer, the learner is told and keeps the link', async ({ page }) => {
    const requests = outside(page);
    await page.clock.install();
    await page.goto(`${base}/nohost.html`);
    await expect(facade(page, 0).locator('button')).toBeVisible();

    await facade(page, 0).locator('button').click();
    await expect(facade(page, 0)).toHaveAttribute('data-exe-embed-facade', 'opening');
    // Nobody answers the handshake; the content does not wait for ever.
    await page.clock.fastForward(4000);

    await expect(facade(page, 0)).toHaveAttribute('data-exe-embed-facade', 'unavailable');
    await expect(facade(page, 0).locator('[role="status"]')).toHaveText(/cannot be shown here/);
    await expect(facade(page, 0).locator('a')).toHaveAttribute('href', `https://www.youtube.com/watch?v=${FILM}`);
    expect(requests).toEqual([]);

    await content(page).locator('#ask').click();
    await page.clock.fastForward(4000);
    await expect(content(page).locator('#heard')).toHaveText('no host');
});

test('a sandboxed page in a tab of its own has no one to ask, and offers only the link', async ({ page }) => {
    const requests = outside(page);

    await page.goto(`${base}/content.sandboxed.html`);

    await expect(page.locator('[data-exe-embed-facade]')).toHaveCount(3);
    await expect(page.locator('[data-exe-embed-facade] button')).toHaveCount(0);
    await expect(page.locator('[data-exe-embed-facade] a').first()).toHaveAttribute(
        'href',
        `https://www.youtube.com/watch?v=${FILM}`,
    );
    expect(requests).toEqual([]);
});
