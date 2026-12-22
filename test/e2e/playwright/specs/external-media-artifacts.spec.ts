import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';

import { commandsOf, failWith, installProvider, report, scriptedPlayerFrame } from '../helpers/scripted-video-provider';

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
 * the thing. The host half answers, in one panel beside the content, and only for what
 * its policy allows.
 *
 * The artifacts are built into a temp directory by this spec, so it never depends on
 * whether someone remembered to run the build first. The provider is scripted: nothing
 * here leaves the machine.
 */
const VIDEO = 'aqz-KE-bpKQ';
const SANDBOX = 'allow-scripts allow-forms allow-downloads';

/**
 * What an author pastes: a provider's embed, one no provider of ours covers, and Canva's
 * responsive snippet — a zero-height box that reserves space with padding and clips, with
 * the iframe positioned over it. The last button is what an iDevice does: ask for a video
 * it will drive itself.
 */
const CONTENT = `<!doctype html><meta charset="utf-8"><title>Content</title><body>
<iframe id="yt" title="A film" src="https://www.youtube.com/embed/${VIDEO}?start=12" width="480" height="270"></iframe>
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
    const media = await window.exeExternalMediaChild.media.openMedia({ provider: 'youtube', videoId: '${VIDEO}', start: 3 });
    if (!media) { heard.textContent = 'no host'; return; }
    for (const name of ['ready', 'timeupdate', 'closed', 'error']) {
        media.on(name, payload => { heard.textContent += name + (payload && payload.currentTime ? ':' + payload.currentTime : '') + ' '; });
    }
    window.pauseIt = () => media.pause();
});
</script>
</body>`;

const hostPage = (options: { host?: string; container?: boolean; sandbox?: string }) =>
    `<!doctype html><meta charset="utf-8"><title>Host</title>
<style>#layout{display:flex;gap:12px}#content{width:540px;height:700px;border:1px solid #888}#media{flex:1}</style>
<body><div id="layout">
<iframe id="content" title="Content" sandbox="${options.sandbox ?? SANDBOX}" src="./content.framed.html"></iframe>
${options.container === false ? '' : '<div id="media"></div>'}
</div>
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
    })
        .replace('<body>', '<body><button id="original" onclick="this.textContent += 1">Original</button>')
        .replace('content.framed.html', 'download.framed.html'),
    'download.framed.html': `<script src="./${ARTIFACT_NAMES.child}"></script>
        <script>window.downloadElpx = () => document.title = 'Rebuilt';</script>
        <button id="course" onclick="downloadElpx()">Download</button>`,
    // A top-level page in an opaque origin, the way a platform serves a package in its own tab.
    'content.sandboxed.html': CONTENT,
    'host.html': hostPage({ host: `{ panel: document.getElementById('media') }` }),
    'host-inline.html': hostPage({
        host: `{ panel: document.getElementById('media'), inline: true, policy: { strict: true } }`,
    }),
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
    // The real build command, so this covers the entry point a developer and CI run.
    execFileSync('bun', ['scripts/build-external-media.ts', '--out', dir], {
        cwd: join(__dirname, '../../../..'),
        stdio: 'pipe',
    });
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
    const panel = page.locator('.exe-media-inline');
    await host.evaluate(node => {
        node.style.height = '320px';
    });
    // A site-wide dark background on divs must not cover the course around the video.
    await page.addStyleTag({ content: '.exe-media-clip { background: #282828 !important }' });
    const bounds = await host.boundingBox();
    const corner = { x: bounds!.x + 4, y: bounds!.y + 4, width: 3, height: 3 };
    const before = await page.screenshot({ clip: corner });
    await box.locator('button').click();
    const provider = await scriptedPlayerFrame(page, '.exe-media-inline iframe');
    await expect(box).toHaveAttribute('data-exe-embed-facade', 'open');
    await expect(panel.locator('.exe-media-panel__bar')).toHaveCount(0);
    expect(await page.screenshot({ clip: corner })).toEqual(before);
    const distance = async () => {
        const a = await panel.boundingBox();
        const b = await box.boundingBox();
        if (!a || !b) return Infinity;
        return Math.max(
            Math.abs(a.x - b.x),
            Math.abs(a.y - b.y),
            Math.abs(a.width - b.width),
            Math.abs(a.height - b.height),
        );
    };
    await expect.poll(distance).toBeLessThan(1.5);
    await failWith(provider, 150);
    await expect(panel.locator('.exe-media-panel__link')).toHaveAttribute(
        'href',
        `https://www.youtube.com/watch?v=${VIDEO}`,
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
    // Even a very large rectangle cannot take input outside the trusted frame.
    await box.evaluate(node => {
        node.style.cssText = 'position:fixed;left:-100px;top:-100px;width:2000px;height:1200px';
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
    expect(src.origin + src.pathname).toBe(`https://www.youtube-nocookie.com/embed/${VIDEO}`);
    expect(src.searchParams.get('start')).toBe('12');
    await expect(player(page)).toHaveAttribute('sandbox', /^(?!.*allow-top-navigation)(?=.*allow-scripts).*$/);
    await expect(player(page)).toHaveAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    await expect(facade(page, 0)).toHaveAttribute('data-exe-embed-facade', 'open');
    // The link to the provider's page is here, on a page whose tabs are ordinary ones.
    await expect(page.locator('.exe-media-panel__link')).toHaveAttribute(
        'href',
        `https://www.youtube.com/watch?v=${VIDEO}`,
    );

    // Closed by the learner: the content hears of it, and the box offers it again.
    await page.locator('.exe-media-panel__close').click();
    await expect(player(page)).toHaveCount(0);
    await expect(facade(page, 0)).toHaveAttribute('data-exe-embed-facade', 'idle');
    await expect.poll(() => page.evaluate(() => document.activeElement?.id)).toBe('content');
});

test('content can drive the video it asked for, and hears only what the player says', async ({ page }) => {
    await installProvider(page);
    await page.goto(`${base}/host.html`);

    await content(page).locator('#ask').click();
    const frame = await scriptedPlayerFrame(page, '#media .exe-media-panel iframe');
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
    await expect(facade(page, 0).locator('a')).toHaveAttribute('href', `https://www.youtube.com/watch?v=${VIDEO}`);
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
        `https://www.youtube.com/watch?v=${VIDEO}`,
    );
    expect(requests).toEqual([]);
});
