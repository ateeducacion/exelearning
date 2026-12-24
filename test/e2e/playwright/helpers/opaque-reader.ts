/**
 * An exported package in the real isolated viewer.
 *
 * A fixture `.elpx` is exported to HTML5 by the product's own command, and a viewer page as a
 * host writes one shows it: the released package reader (`package-reader.min.js`) renders the
 * course into a frame sandboxed without `allow-same-origin`, and the released external-media
 * host bundle is attached to that frame, inline and with the strict policy. Nothing is
 * stubbed but the providers (helpers/scripted-video-provider.ts).
 *
 * The same export can be opened as an ordinary page in a frame that is not sandboxed: the
 * reference, whose geometry the isolated viewer is expected to match. Both are served from
 * one loopback server per worker, at the same frame size, so their rectangles compare as
 * they are.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, type Frame, type Locator, type Page } from '@playwright/test';
import { unzipSync } from 'fflate';
import { lookup } from 'mime-types';

const run = promisify(execFile);
const REPO = resolve(__dirname, '../../../..');
const FIXTURES = join(REPO, 'test/fixtures/external-media');

/** The two YouTube clips of the fixtures, as their README names them: the film and the demo. */
export const FILM = 'aqz-KE-bpKQ';
export const DEMO = 'M7lc1UVf-VE';

/** The host's inline surface in the viewer page, and the provider frame it holds. */
export const INLINE_PLAYER = '.exe-media-inline';
export const INLINE_PLAYER_FRAME = `${INLINE_PLAYER} iframe`;
/** The host's own Play control, drawn when the browser refuses to start the video. */
export const HOST_PLAY_CONTROL = '.exe-media-clip .exe-media-panel__play';

/** The three built files a host vendors. */
export interface ViewerBuild {
    /** `exe-external-media-host.min.js`: runs in the viewer page. */
    host: string;
    /** `exe-external-media-child.min.js`: handed to the reader, which puts it in every course page. */
    child: string;
    /** `package-reader.min.js`. */
    reader: string;
}

/**
 * The build under test: the working tree's, unless the environment names another.
 *
 *   E2E_EXTERNAL_MEDIA_DIST  a directory holding another pair of external-media bundles
 *   E2E_PACKAGE_READER       another build of package-reader.min.js
 *
 * This is how a spec is run against an earlier build without touching the tree, to show
 * that it fails there.
 */
export function viewerBuild(): ViewerBuild {
    const dist = process.env.E2E_EXTERNAL_MEDIA_DIST || join(REPO, 'public/app/common/exe_external_media/dist');
    return {
        host: join(dist, 'exe-external-media-host.min.js'),
        child: join(dist, 'exe-external-media-child.min.js'),
        reader: process.env.E2E_PACKAGE_READER || join(REPO, 'public/app/embedding/package-reader.min.js'),
    };
}

/**
 * Give the editor the bundles the environment names, where it names any: the same switch as
 * {@link viewerBuild}, for a spec that runs in the editor's own preview instead of this viewer.
 */
export async function routeViewerBuild(page: Page): Promise<void> {
    if (!process.env.E2E_EXTERNAL_MEDIA_DIST) return;
    const { host, child } = viewerBuild();
    await page.route(/\/exe-external-media-(host|child)\.min\.js(\?|$)/, route =>
        route.fulfill({
            contentType: 'text/javascript; charset=utf-8',
            body: readFileSync(route.request().url().includes('-host.') ? host : child),
        }),
    );
}

export interface OpenOptions {
    /** The package page to start on, e.g. `html/second-page.html`. The first page by default. */
    start?: string;
    /** Open the export as an ordinary page in a frame that is not sandboxed, with no host. */
    reference?: boolean;
    /** Export with this theme instead of the fixture's own. */
    theme?: string;
    /** The size of the course frame, 1000 by 760 by default. */
    width?: number;
    height?: number;
}

/** A rectangle in the coordinates of the course frame's viewport. */
export interface Box {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** The host's inline player as the viewer page has it. */
export interface PlayerBox extends Box {
    /** Mounted and playing, and not shown: no picture, and nothing of it can be reached. */
    hidden: boolean;
    /** The pointer goes through it to the course under it. */
    through: boolean;
}

/** Who the viewer page finds at a point of the course: the course itself, or something of the host's over it. */
export type Target = 'course' | 'player' | 'play-control' | 'host';

export interface OpenedPackage {
    page: Page;
    /** The course page. The same frame for the life of the viewer, whatever page it shows. */
    course: Frame;
    /** The host's inline surface (`.exe-media-inline`) in the viewer page. */
    player: Locator;
    /** Where the host has its inline player, or null when it has none. */
    playerBox(): Promise<PlayerBox | null>;
    /** Where a course element is. */
    boxOf(selector: string): Promise<Box>;
    /** Wait until the host's player is shown exactly over a course element. */
    expectPlayerOver(selector: string, tolerance?: number): Promise<void>;
    /** Wait until the host shows no player: there is none, or the one there is is hidden. */
    expectNoPlayerShown(): Promise<void>;
    /** Who takes the pointer at the centre of a course element. */
    targetAt(selector: string): Promise<Target>;
    /**
     * A real mouse click at the centre of a course element, whatever is painted over it.
     * @returns who took it
     */
    clickAt(selector: string): Promise<Target>;
    /** Show another page of the package, as the viewer does when a link of the course is followed. */
    goto(path: string): Promise<void>;
}

interface Opening {
    html: string;
    zip: Buffer;
    files?: Record<string, Uint8Array>;
}

const openings: Opening[] = [];
const exported = new Map<string, Promise<Buffer>>();
let listening: Promise<string> | undefined;
let workdir: string | undefined;

/** Export a fixture to HTML5 with the product's own command, once per worker and theme. */
function exportFixture(fixture: string, theme?: string): Promise<Buffer> {
    const input = isAbsolute(fixture)
        ? fixture
        : join(FIXTURES, fixture.endsWith('.elpx') ? fixture : `${fixture}.elpx`);
    const key = `${input}\n${theme ?? ''}`;
    let zip = exported.get(key);
    if (!zip) {
        if (!workdir) {
            const created = mkdtempSync(join(tmpdir(), 'exe-opaque-reader-'));
            workdir = created;
            process.once('exit', () => rmSync(created, { recursive: true, force: true }));
        }
        const output = join(workdir, `${exported.size}.zip`);
        zip = run(
            'bun',
            ['src/cli/index.ts', 'elp:export', input, output, 'html5', ...(theme ? ['--theme', theme] : [])],
            { cwd: REPO, windowsHide: true, timeout: 120000 },
        ).then(() => readFileSync(output));
        exported.set(key, zip);
    }
    return zip;
}

function serve(request: IncomingMessage, response: ServerResponse): void {
    const [id, ...rest] = decodeURIComponent((request.url ?? '/').split('?')[0])
        .slice(1)
        .split('/');
    const opening = openings[Number(id)];
    const name = rest.join('/');
    // The built files, by the names the viewer page asks for them under.
    const script = /^(host|child|reader)\.js$/.exec(name)?.[1] as keyof ViewerBuild | undefined;
    const send = (type: string, body: Uint8Array | string) => {
        const bytes = Buffer.from(body);
        // A media element asks for a range, and will not seek in a file served without one.
        const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
        const from = range ? Number(range[1]) : 0;
        const to = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
        response.writeHead(range ? 206 : 200, {
            'Content-Type': type,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
            ...(range ? { 'Content-Range': `bytes ${from}-${to}/${bytes.length}` } : {}),
        });
        response.end(range ? bytes.subarray(from, to + 1) : bytes);
    };
    if (!opening) response.writeHead(404).end('not found');
    else if (name === '') send('text/html; charset=utf-8', opening.html);
    else if (script) send('text/javascript; charset=utf-8', readFileSync(viewerBuild()[script]));
    else if (name === 'package.zip') send('application/zip', opening.zip);
    else if (name.startsWith('pkg/') && opening.files?.[name.slice(4)]) {
        send(lookup(name) || 'application/octet-stream', opening.files[name.slice(4)]);
    } else response.writeHead(404).end('not found');
}

/** One loopback server per worker, for as long as the worker lives. */
function origin(): Promise<string> {
    listening ??= new Promise(done => {
        const server = createServer(serve).listen(0, '127.0.0.1', () => {
            const address = server.address();
            done(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`);
        });
        server.unref();
    });
    return listening;
}

function viewerPage({ start, reference }: OpenOptions, width: number, height: number): string {
    const frame = `id="course" title="Course" style="width:${width}px;height:${height}px;border:1px solid #888;margin:0 8px;background:#fff"`;
    const head = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Package viewer</title>';
    const title =
        '<body style="margin:0;background:#dde"><h1 style="font:16px sans-serif;margin:8px">Package viewer</h1>';
    if (reference)
        return `${head}${title}<iframe ${frame} src="./pkg/${start ?? 'index.html'}" allowfullscreen></iframe>`;
    return `${head}${title}<iframe ${frame}></iframe>
<script src="./host.js"></script>
<script type="module">
import { readPackage, renderPackage, PREVIEW_SANDBOX } from './reader.js';
const frame = document.getElementById('course');
frame.setAttribute('sandbox', PREVIEW_SANDBOX);
window.media = window.exeExternalMediaHost.attach(frame, { inline: true, policy: { strict: true } });
const [child, zip] = await Promise.all([
    fetch('./child.js').then(answer => answer.text()),
    fetch('./package.zip').then(answer => answer.arrayBuffer()),
]);
const input = await readPackage(zip);
window.reader = renderPackage(frame, { ...input, indexEntry: 'index.html' }, {
    child, root: '', initial: ${JSON.stringify(start ? { path: start } : undefined)},
});
</script>`;
}

/**
 * Open an exported fixture in the isolated viewer, or as the reference.
 *
 * @param fixture a name in test/fixtures/external-media (with or without `.elpx`), or an absolute path
 */
export async function openPackage(page: Page, fixture: string, options: OpenOptions = {}): Promise<OpenedPackage> {
    const { width = 1000, height = 760 } = options;
    const zip = await exportFixture(fixture, options.theme);
    const id = openings.push({
        html: viewerPage(options, width, height),
        zip,
        files: options.reference ? unzipSync(new Uint8Array(zip)) : undefined,
    });
    await page.setViewportSize({ width: width + 40, height: height + 80 });
    await page.goto(`${await origin()}/${id - 1}/`);
    const element = await page.locator('#course').elementHandle();
    const course = await element?.contentFrame();
    if (!course) throw new Error('the course frame has no document');

    /** The page of the package has run its scripts: the bootstrap document of the viewer is not one. */
    const shown = () =>
        expect
            .poll(
                () =>
                    course
                        .evaluate(
                            () =>
                                document.readyState === 'complete' &&
                                !!document.querySelector('.exe-content') &&
                                !document.documentElement.hasAttribute('data-left'),
                        )
                        .catch(() => false),
                { timeout: 30000 },
            )
            .toBe(true);
    await shown();

    /** The corner of the course viewport in the viewer page. */
    const corner = () =>
        page.locator('#course').evaluate(frame => {
            const { x, y } = frame.getBoundingClientRect();
            return { x: x + frame.clientLeft, y: y + frame.clientTop };
        });

    const boxOf = (selector: string) =>
        course
            .locator(selector)
            .first()
            .evaluate(node => {
                const { x, y, width, height } = node.getBoundingClientRect();
                return { x, y, width, height };
            });

    const playerBox = () =>
        page.evaluate(selector => {
            const mount = document.querySelector<HTMLElement>(selector);
            const frame = document.querySelector<HTMLElement>('#course');
            if (!mount || !frame) return null;
            const at = mount.getBoundingClientRect();
            const from = frame.getBoundingClientRect();
            const style = getComputedStyle(mount);
            return {
                x: at.x - from.x - frame.clientLeft,
                y: at.y - from.y - frame.clientTop,
                width: at.width,
                height: at.height,
                hidden: style.opacity === '0',
                through: style.pointerEvents === 'none',
            };
        }, INLINE_PLAYER);

    /** The centre of a course element in the viewer page, with the element scrolled into the frame. */
    const centre = async (selector: string): Promise<{ x: number; y: number }> => {
        const target = course.locator(selector).first();
        await target.evaluate(node => {
            const { top, bottom } = node.getBoundingClientRect();
            // At once: an exported page scrolls smoothly, and a point taken on the way is not where it ends.
            if (top < 0 || bottom > innerHeight) node.scrollIntoView({ block: 'center', behavior: 'instant' });
        });
        // The player trails a slot that moved by a frame, and the host by the message that says so.
        const painted = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        await course.evaluate(painted);
        await page.evaluate(painted);
        const [from, box] = await Promise.all([corner(), boxOf(selector)]);
        return { x: from.x + box.x + box.width / 2, y: from.y + box.y + box.height / 2 };
    };

    const top = ({ x, y }: { x: number; y: number }) =>
        page.evaluate(
            ([left, upper, inline, control]) => {
                const found = document.elementFromPoint(left, upper);
                if (found?.id === 'course') return 'course';
                if (found?.closest(control)) return 'play-control';
                return found?.closest(inline) ? 'player' : 'host';
            },
            [x, y, INLINE_PLAYER, HOST_PLAY_CONTROL] as const,
        );

    return {
        page,
        course,
        player: page.locator(INLINE_PLAYER),
        playerBox,
        boxOf,
        async expectPlayerOver(selector, tolerance = 1.5) {
            await expect
                .poll(async () => {
                    const [player, box] = await Promise.all([playerBox(), boxOf(selector).catch(() => null)]);
                    if (!player || !box) return 'no player, or no element';
                    if (player.hidden) return 'the player is hidden';
                    const apart = Math.max(
                        ...(['x', 'y', 'width', 'height'] as const).map(side => Math.abs(player[side] - box[side])),
                    );
                    const round = (value: Box) => [value.x, value.y, value.width, value.height].map(Math.round);
                    return apart <= tolerance ? 'over' : `player ${round(player)} element ${round(box)}`;
                })
                .toBe('over');
        },
        async expectNoPlayerShown() {
            await expect.poll(async () => (await playerBox())?.hidden ?? true).toBe(true);
        },
        targetAt: async selector => top(await centre(selector)),
        async clickAt(selector) {
            const point = await centre(selector);
            const target = await top(point);
            await page.mouse.click(point.x, point.y);
            return target;
        },
        async goto(path) {
            if (options.reference) {
                await course.goto(new URL(`pkg/${path}`, page.url()).href);
                return;
            }
            // The document that is leaving is marked, so the wait is for the one that replaces it.
            await course.evaluate(() => document.documentElement.setAttribute('data-left', ''));
            await page.evaluate(
                target =>
                    (window as never as { reader: { navigate(to: { path: string }): void } }).reader.navigate(target),
                { path },
            );
            await shown();
        },
    };
}
