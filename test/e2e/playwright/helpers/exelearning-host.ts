/**
 * Live mod_exelearning host adapter.
 *
 * The SCORM lanes drive a package inside Moodle's own SCORM player. This one drives the
 * same content inside the eXeLearning plugin, which is a different serving model: the
 * plugin extracts the ELPX, injects its own copy of the SCORM 1.2 runtime into every
 * page, and bridges what that runtime writes to its own endpoint instead of to an LMS
 * API object. Everything the plugin then records — attempt rows, grade items, the
 * gradebook — is read back through the CLI helpers, never inferred from the browser.
 *
 * The plugin has two viewers and this adapter drives both. The released one serves the
 * package in Moodle's own origin and keeps one `window.API` on the Moodle page. The opaque
 * one sandboxes the frame without `allow-same-origin`, builds a `window.API` inside every
 * package page and has the Moodle page make the tracking request. So the content is
 * reached from the frame ELEMENT through Playwright, never by its address and never
 * through the Moodle page's DOM, and the API is observed in the window that owns it.
 */
import { execFileSync } from 'child_process';
import { expect, type Frame, type Page, type Response } from '@playwright/test';

import { createIdeviceDriver } from './idevice-drivers';
import type { HostActivity, HostSco, LmsHost } from './lms-host';

const CONTAINER = process.env.EXE_MOODLE_CONTAINER ?? 'exeaudit-moodle-1';
const CLI_DIR = process.env.EXE_MOODLE_CLI_DIR ?? '/var/www/html/exeaudit';
const BASE_URL = process.env.EXE_BASE_URL ?? 'http://localhost:8096';
const PASSWORD = process.env.EXE_PASSWORD ?? 'Audit#1234';

/** The iframe the plugin serves its extracted content in. */
export const EXE_FRAME_ID = 'exelearningobject';

export interface ExeGradeItem {
    itemnumber: number;
    objectid: string;
    name: string;
    deleted: number;
}

export interface ExeActivity {
    cmid: number;
    instanceid: number;
    courseid: number;
    name: string;
    grademodel: number;
    gradeenabled: number;
    grademethod: number;
    grademax: number;
    maxattempt: number;
    url: string;
    gradeitems: ExeGradeItem[];
}

export interface ExeAttemptRow {
    attempt: number;
    itemnumber: number;
    rawscore: number | null;
    maxscore: number | null;
    scaledscore: number | null;
    status: string;
    gradable: number;
    session: string;
}

export interface ExeState {
    cmid: number;
    instanceid: number;
    grademodel: number;
    gradeenabled: number;
    username: string;
    attempts: ExeAttemptRow[];
    gradeitems: ExeGradeItem[];
    gradebook: { itemnumber: number; itemname: string; grademax: number; grade: number | null }[];
}

/**
 * Run one of the plugin harness CLI scripts inside the Moodle container.
 *
 * @param script File name under the mounted CLI directory.
 * @param args Command-line arguments for it.
 * @returns Whatever the script printed, parsed as JSON.
 */
function cli<T>(script: string, args: string[]): T {
    const out = execFileSync('docker', ['exec', CONTAINER, 'php', `${CLI_DIR}/${script}`, ...args], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
    });
    // Moodle prints deprecation notices to stdout in DEBUG mode; the JSON document is
    // the last thing written, so parse from its opening brace rather than the top.
    const start = out.indexOf('{');
    if (start === -1) throw new Error(`${script} printed no JSON:\n${out}`);
    return JSON.parse(out.slice(start)) as T;
}

/**
 * Create one activity from an ELPX package.
 *
 * @param options Package path inside the container plus the grading configuration.
 * @returns The created activity, including the grade items the plugin detected.
 */
export function addExeActivity(options: {
    packagePath: string;
    name: string;
    grademodel: number;
    gradeenabled?: number;
    grademethod?: number;
    maxattempt?: number;
}): ExeActivity {
    return cli<ExeActivity>('add_exelearning.php', [
        `--package=${options.packagePath}`,
        `--name=${options.name}`,
        `--grademodel=${options.grademodel}`,
        `--gradeenabled=${options.gradeenabled ?? 1}`,
        `--grademethod=${options.grademethod ?? 0}`,
        `--maxattempt=${options.maxattempt ?? 0}`,
    ]);
}

/**
 * Read everything the plugin has recorded for one learner on one activity.
 *
 * @param cmid Course-module id.
 * @param username Learner to read.
 * @returns Attempt rows, grade items and gradebook values.
 */
export function readExeState(cmid: number, username: string): ExeState {
    return cli<ExeState>('read_exelearning_state.php', [`--cmid=${cmid}`, `--username=${username}`]);
}

/**
 * The frame the package runs in, found from its element.
 *
 * @param page Page holding the activity.
 * @returns The frame; it stays the same object while the package moves between its pages.
 */
export async function packageFrame(page: Page): Promise<Frame> {
    const element = await page.locator(`#${EXE_FRAME_ID}`).elementHandle();
    const frame = await element?.contentFrame();
    if (!frame) throw new Error('the plugin content frame is not present');
    return frame;
}

/**
 * Whether the page shows the package in an opaque origin, as its own sandbox says.
 *
 * @param page Page holding the activity.
 * @returns True for the opaque viewer, false for the same-origin one.
 */
export async function isOpaqueViewer(page: Page): Promise<boolean> {
    const sandbox = await page.locator(`#${EXE_FRAME_ID}`).getAttribute('sandbox');
    return sandbox !== null && !sandbox.split(/\s+/).includes('allow-same-origin');
}

/**
 * The window that owns the SCORM API the content talks to.
 *
 * @param page Page holding the activity.
 * @returns The package frame in the opaque viewer, the Moodle page in the released one.
 */
async function apiOwner(page: Page): Promise<Frame> {
    return (await isOpaqueViewer(page)) ? packageFrame(page) : page.mainFrame();
}

/**
 * Log in and open one activity, waiting until its content frame is live.
 *
 * @param page Playwright page to drive.
 * @param cmid Activity to open.
 * @param username Learner account.
 */
export async function openExeActivity(page: Page, cmid: number, username: string): Promise<void> {
    await page.goto(`${BASE_URL}/login/index.php`);
    // Moodle 5 rebuilds the password input as a "sensitive" field after load; filling
    // before that lands writes into an element the form then replaces, and the POST
    // arrives with an empty password.
    await page
        .locator('.login-form-password .toggle-sensitive-btn')
        .waitFor({ timeout: 15000 })
        .catch(() => {});
    await page.fill('#username', username);
    await page.locator('#password').fill(PASSWORD);
    await Promise.all([page.waitForLoadState('load'), page.click('#loginbtn')]);

    await page.goto(`${BASE_URL}/mod/exelearning/view.php?id=${cmid}`);
    await page.frameLocator(`#${EXE_FRAME_ID}`).locator('.idevice_node').first().waitFor({ timeout: 30000 });
}

/**
 * What the plugin actually installed into the page it is serving.
 *
 * This is the "one runtime, once" question: the plugin replaces the two runtime files
 * inside the package, but a package that already referenced them would end up with two
 * script tags pointing at the same file, and a runtime that installs itself twice binds
 * its listeners twice.
 *
 * @param page Page whose content frame to inspect.
 * @returns Script counts, the runtime's own version, the page's SCO entry if it kept one,
 *          and which of the two windows holds a SCORM API.
 */
export async function readRuntimeAuthority(page: Page): Promise<{
    wrapperTags: number;
    scoFunctionsTags: number;
    bridgeTags: number;
    runtimeVersion: string | null;
    hasRegistry: boolean;
    bodyClass: string;
    bodyOnload: string | null;
    apiOnMoodlePage: boolean;
    apiInPackage: boolean;
}> {
    const hasApi = () => Boolean((window as unknown as { API?: unknown }).API);
    const frame = await packageFrame(page);
    const apiOnMoodlePage = await page.evaluate(hasApi);
    const apiInPackage = await frame.evaluate(hasApi);

    const served = await frame.evaluate(() => {
        const scope = window as unknown as {
            exeScorm12?: { runtimeVersion?: string; activities?: unknown };
        };
        const srcs = [...document.querySelectorAll('script[src]')].map(node => node.getAttribute('src') ?? '');
        return {
            wrapperTags: srcs.filter(src => src.endsWith('SCORM_API_wrapper.js')).length,
            scoFunctionsTags: srcs.filter(src => src.endsWith('SCOFunctions.js')).length,
            bridgeTags: srcs.filter(src => src.endsWith('exe_scorm_bridge.js')).length,
            runtimeVersion: scope.exeScorm12?.runtimeVersion ?? null,
            hasRegistry: scope.exeScorm12?.activities !== undefined,
            bodyClass: document.body.className,
            bodyOnload: document.body.getAttribute('onload'),
        };
    });
    return { ...served, apiOnMoodlePage, apiInPackage };
}

/**
 * Count every call the served content makes to the plugin's SCORM API.
 *
 * Must be installed before the activity page loads: the plugin assigns `window.API` while
 * the page initialises, and this replaces that property with an accessor that wraps
 * whatever is assigned. Without it there is no way to say "the runtime initialised once"
 * — which is the only thing that makes a duplicated script tag observable.
 *
 * Playwright runs the script in every frame and on every navigation, before any script of
 * the document, so whichever window gets the API has the accessor in place. The count
 * lives as long as that window: the whole visit on the Moodle page, and one package page in
 * the opaque viewer, where each page of the package builds an API of its own.
 *
 * @param page Page that will host the activity.
 */
export async function countApiCalls(page: Page): Promise<void> {
    await page.addInitScript(() => {
        const scope = window as unknown as { __exeApiCalls?: string[]; API?: unknown };
        scope.__exeApiCalls = [];
        let assigned: Record<string, unknown> | undefined;
        Object.defineProperty(scope, 'API', {
            configurable: true,
            get() {
                return assigned;
            },
            set(value: Record<string, unknown>) {
                assigned = new Proxy(value, {
                    get(target, property) {
                        const member = (target as Record<string | symbol, unknown>)[property];
                        if (typeof member !== 'function') return member;
                        return (...args: unknown[]) => {
                            scope.__exeApiCalls?.push(String(property));
                            return (member as (...rest: unknown[]) => unknown).apply(target, args);
                        };
                    },
                });
            },
        });
    });
}

/**
 * How many times the content called one API method so far.
 *
 * @param page Page the counter was installed on.
 * @param method SCORM API method name.
 * @returns Call count.
 */
export async function apiCallCount(page: Page, method: string): Promise<number> {
    const owner = await apiOwner(page);
    const calls = await owner.evaluate(() => (window as unknown as { __exeApiCalls?: string[] }).__exeApiCalls);
    if (!calls) throw new Error('countApiCalls() was not installed before the activity was opened');
    return calls.filter(name => name === method).length;
}

/**
 * Fire the end-of-session event the runtime listens for, inside the content frame.
 *
 * A real navigation would destroy the counter along with the window that holds it, so the
 * event is dispatched and the counts read from the still-live page. What is under test is
 * how many handlers respond, which is exactly what a doubly-loaded runtime gets wrong.
 *
 * @param page Page holding the content frame.
 */
export async function dispatchPageHide(page: Page): Promise<void> {
    const frame = await packageFrame(page);
    await frame.evaluate(() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    });
}

/** What the plugin answered to one tracking POST. */
export interface TrackAck {
    ok?: boolean;
    noop?: boolean;
    rawscore?: number;
}

/**
 * Watch the tracking endpoint from now on.
 *
 * The request is made by the Moodle page in both viewers, so what the server answered is
 * observable the same way in both, and it is the only evidence used here: that the content
 * handed its data over proves nothing about it being saved.
 *
 * @param page Page that holds, or will hold, the activity.
 * @returns `saved()` waits until the endpoint has answered the data the SCORM API holds at
 *          that moment and returns every answer so far, in order; `stop()` ends the watch.
 */
function watchTracking(page: Page): { saved(): Promise<TrackAck[]>; stop(): void } {
    const exchanges: Promise<{ suspendData?: string; ack: TrackAck }>[] = [];
    const collect = (response: Response): void => {
        const request = response.request();
        if (request.method() !== 'POST' || !response.url().includes('/mod/exelearning/track.php')) return;
        const sent = request.postDataJSON() as { cmi?: Record<string, string> } | null;
        exchanges.push(
            response.json().then(
                ack => ({ suspendData: sent?.cmi?.['cmi.suspend_data'], ack: ack as TrackAck }),
                // Not the endpoint's own answer, so it acknowledges nothing.
                () => ({ ack: {} }),
            ),
        );
    };
    page.on('response', collect);

    return {
        async saved(): Promise<TrackAck[]> {
            const owner = await apiOwner(page);
            // The tracker waits 500 ms for more writes before it sends, so the first answer
            // may be to older data. Every POST carries the whole buffer: the one that matters
            // is the one with what the API holds now.
            await expect
                .poll(
                    async () => {
                        const held = await owner.evaluate(() => {
                            const { API } = window as unknown as { API: { LMSGetValue(key: string): string } };
                            return API.LMSGetValue('cmi.suspend_data');
                        });
                        return (await Promise.all(exchanges)).some(exchange => exchange.suspendData === held);
                    },
                    { message: 'track.php answered the data the SCORM API holds', timeout: 20000 },
                )
                .toBe(true);
            return (await Promise.all(exchanges)).map(exchange => exchange.ack);
        },
        stop(): void {
            page.off('response', collect);
        },
    };
}

/**
 * Answer something in the content and wait for the plugin to answer for it.
 *
 * The watch starts BEFORE the action, so an answer that arrives quickly cannot be missed.
 *
 * @param page The page to watch.
 * @param action What to do while watching; it must leave a score behind.
 * @returns Every answer of the tracking endpoint, in order.
 */
export async function withTrackPost(page: Page, action: () => Promise<void>): Promise<TrackAck[]> {
    const tracking = watchTracking(page);
    try {
        await action();
        return await tracking.saved();
    } finally {
        tracking.stop();
    }
}

/**
 * Bind an LmsHost to a live mod_exelearning activity.
 *
 * The plugin is not a SCORM player: it serves the whole export as a website in one iframe
 * and pages are navigated by URL, not launched as SCOs. Wearing the same interface anyway
 * lets the declared scenarios — the ones the SCORM matrix runs — drive this host too, so
 * the two are answering the same question about the same content.
 *
 * @param page The page holding the activity.
 * @param cmid Activity to drive.
 * @returns A host the scenario runner can drive.
 */
export function createExeLearningHost(page: Page, cmid: number): LmsHost {
    const idevices = createIdeviceDriver(page, EXE_FRAME_ID);
    const tracking = watchTracking(page);
    let base: string | null = null;

    return {
        module: 'scorm',
        frameId: EXE_FRAME_ID,
        idevices,

        async login(username: string): Promise<void> {
            await openExeActivity(page, cmid, username);
            const src = await page.locator(`#${EXE_FRAME_ID}`).getAttribute('src');
            if (!src) throw new Error('the plugin served no content frame');
            base = src.replace(/[^/]*$/, '');
        },

        async openSco(_activity: HostActivity, sco?: HostSco): Promise<void> {
            const launch = sco?.launch ?? 'index.html';
            const frame = await packageFrame(page);
            const isLaunch = (url: URL) => url.pathname.endsWith(`/${launch}`);
            if (isLaunch(new URL(frame.url()))) return;
            await page.locator(`#${EXE_FRAME_ID}`).evaluate((element, url) => {
                (element as HTMLIFrameElement).src = url;
            }, `${base}${launch}`);
            // Playwright's own view of the frame, not `contentWindow.location`: the host
            // page reads that stale or not at all while the navigation is in flight.
            await frame.waitForURL(isLaunch);
        },

        async waitReady(): Promise<void> {
            await idevices.waitForScormActive();
        },

        async exitPlayer(): Promise<void> {
            await dispatchPageHide(page);
            // Every declared scenario answers something, so there is always a last save.
            await tracking.saved();
        },

        async readParentCmi(): Promise<Record<string, string> | null> {
            // The plugin's bridge keeps no LMS-side data model to read: what it produced
            // is in its own tables, which is what this lane asserts on.
            return null;
        },
    };
}
