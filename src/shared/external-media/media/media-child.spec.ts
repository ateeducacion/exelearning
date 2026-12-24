import { beforeEach, describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import { createMediaBridge, DEFAULT_HELLO_TIMEOUT_MS, type MediaBridge } from './media-child';

/**
 * The content side: announce, pair, and hand the caller a controller. Nothing happens
 * until someone asks, and nobody is left waiting for a host that is not there.
 */
let posted: { message: unknown; target: string }[];
let listeners: ((event: unknown) => void)[];
let ports: { port1: unknown; port2: unknown }[];
let bridge: MediaBridge;
/** The waits for a host, captured instead of run: no real clock in a test. */
let waits: { handler: () => void; ms: number }[];

const parent = {
    postMessage: (message: unknown, target: string) => posted.push({ message, target }),
};

function makePort() {
    const port = {
        posted: [] as unknown[],
        started: false,
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage: (message: unknown) => port.posted.push(message),
        start: () => {
            port.started = true;
        },
    };
    return port;
}

const helloId = () => (posted[0]?.message as { helloId: string })?.helloId;
const welcome = (id = helloId(), source: unknown = parent, capabilities?: unknown) => {
    const channel = { port1: makePort(), port2: makePort() };
    ports.push(channel);
    listeners.forEach(fn =>
        fn({
            source,
            data: { type: 'exe-media', v: 1, action: 'welcome', helloId: id, capabilities },
            ports: [channel.port2],
        }),
    );
    return channel.port2;
};
const hostPort = () => ports[ports.length - 1].port2 as ReturnType<typeof makePort>;

beforeEach(() => {
    posted = [];
    listeners = [];
    ports = [];
    waits = [];
    let n = 0;
    bridge = createMediaBridge({
        setTimeout: (handler, ms) => waits.push({ handler, ms }),
        win: {
            parent,
            addEventListener: (_t: string, fn: (event: unknown) => void) => listeners.push(fn),
            removeEventListener: (_t: string, fn: (event: unknown) => void) => {
                listeners = listeners.filter(l => l !== fn);
            },
        } as never,
        createHelloId: () => `h${(n += 1)}`,
    });
});

describe('inline placement', () => {
    const slot = { left: 40, top: 20, width: 400, height: 225 };
    for (const [label, capabilities, enabled] of [
        ['a host with slot support', ['inline-slot-v1'], true],
        ['a legacy host', undefined, false],
        ['a different feature', ['unrelated'], false],
        ['a malformed feature list', 'inline-slot-v1', false],
    ] as const) {
        it(label, async () => {
            const opening = bridge.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ', passive: true, slot });
            welcome(helloId(), parent, capabilities);
            const media = await opening;
            expect(media?.inline).toBe(enabled);
            media?.place({ slot });
            const sent = hostPort().posted as { slot?: unknown; action: string }[];
            expect(sent[0].slot).toEqual(enabled ? slot : undefined);
            expect(sent.map(item => item.action)).toEqual(enabled ? ['open', 'place'] : ['open']);
        });
    }
});

/**
 * A caller that has a place for the video in the page hands over the element, not a
 * rectangle: where it is is measured when the host has answered and is known, and again on
 * every frame after that, for as long as the player is over it.
 */
describe('a video that has a place in the page', () => {
    const VIDEO = { provider: 'youtube', videoId: 'aqz-KE-bpKQ', autoplay: true };
    const ALL = ['inline-slot-v1', 'inline-slot-v2', 'viewer-lifecycle-v1'];
    const SLOTS = ['inline-slot-v1'];
    type Rect = { left: number; top: number; width: number; height: number };
    const NO_BOX: Rect = { left: 0, top: 0, width: 0, height: 0 };
    /** Every field of an `open` as it was sent before a host could take more. */
    const OPEN_FIELDS = 'action autoplay passive playbackId provider slot start type v videoId'.split(' ');

    let dom: JSDOM;
    let element: HTMLElement;
    /** Where the element is, or null while it has no box. */
    let rect: Rect | null;
    /** What is painted over all of it, if anything. */
    let cover: HTMLElement | null;
    let frames: (() => void)[];
    let cancelled: number;

    beforeEach(() => {
        dom = new JSDOM('<body><div id="area"><div id="video"></div><div id="veil"></div></div></body>');
        const doc = dom.window.document;
        element = doc.getElementById('video') as HTMLElement;
        rect = { left: 40, top: 20, width: 400, height: 225 };
        cover = null;
        frames = [];
        cancelled = 0;
        // What a browser would say of this page. A DOM library lays nothing out.
        dom.window.Element.prototype.getBoundingClientRect = function () {
            const { left, top, width, height } = (this === element ? rect : null) ?? NO_BOX;
            return { left, top, width, height, right: left + width, bottom: top + height } as DOMRect;
        };
        Object.defineProperty(doc.documentElement, 'clientWidth', { value: 900 });
        Object.defineProperty(doc.documentElement, 'clientHeight', { value: 600 });
        doc.elementsFromPoint = () => [...(cover ? [cover] : []), element];
        Object.assign(dom.window, {
            getComputedStyle: () => ({
                visibility: 'visible',
                opacity: '1',
                position: 'static',
                transform: 'none',
                overflowX: 'visible',
                overflowY: 'visible',
            }),
            requestAnimationFrame: (callback: () => void) => frames.push(callback),
            cancelAnimationFrame: () => {
                cancelled += 1;
            },
        });
    });

    const sent = () => hostPort().posted as { action: string; [key: string]: unknown }[];
    const actions = () => sent().map(message => message.action);
    const frame = () => frames[frames.length - 1]();
    const answer = (action: string, extra: object = {}) =>
        hostPort().onmessage?.({
            data: { type: 'exe-media', v: 1, action, playbackId: sent()[0].playbackId, ...extra },
        });

    async function open(capabilities: unknown, request: object = {}) {
        const opening = bridge.openMedia({ ...VIDEO, ...request, element });
        welcome(helloId(), parent, capabilities);
        return opening;
    }

    describe('with a host that places a video that is driven', () => {
        it('asks for the player unseen and says where it goes at once, in full', async () => {
            const media = await open(ALL, { controls: false });

            expect(media?.inline).toBe(true);
            expect(sent()[0]).toMatchObject({ action: 'open', ...VIDEO, hidden: true, controls: false });
            // The element is this document's. It does not cross, and could not.
            expect(sent()[0]).not.toHaveProperty('element');
            expect(sent()[1]).toEqual({
                type: 'exe-media',
                v: 1,
                action: 'place',
                playbackId: sent()[0].playbackId,
                slot: rect,
                clip: rect,
            });
            expect(sent()).toHaveLength(2);
        });

        /** The games load a video while its place is not displayed, and show it afterwards. */
        it('asks for it unseen while the element has no box, and places it when it has one', async () => {
            rect = null;
            await open(ALL);
            expect(actions()).toEqual(['open']);
            expect(sent()[0]).toMatchObject({ hidden: true });

            frame();
            expect(actions()).toEqual(['open']);
            rect = { left: 40, top: 20, width: 400, height: 225 };
            frame();
            expect(sent()[1]).toMatchObject({ action: 'place', slot: rect });
        });

        it('follows the element from frame to frame, saying only what changed', async () => {
            await open(ALL);
            frame();
            frame();
            expect(actions()).toEqual(['open', 'place']);

            rect = { left: 40, top: -80, width: 400, height: 225 };
            frame();
            expect(sent()[2]).toMatchObject({ slot: rect, clip: { left: 40, top: 0, width: 400, height: 145 } });

            cover = dom.window.document.getElementById('veil');
            frame();
            expect(sent()[3]).toEqual({
                type: 'exe-media',
                v: 1,
                action: 'place',
                playbackId: sent()[0].playbackId,
                hidden: true,
            });
        });

        /** A sound-only question, a minimised game: the sound goes on with nothing to see. */
        it('hides a video that is driven when its element loses its box, and goes on playing it', async () => {
            await open(ALL);
            rect = null;
            frame();

            expect(sent()[2]).toMatchObject({ action: 'place', hidden: true });
            expect(actions()).not.toContain('close');
            frame();
            expect(frames.length).toBeGreaterThan(2);
        });

        /** A map point that is closed stops the video embedded in it. */
        it('closes an embed nobody drives when its box loses its box', async () => {
            await open(ALL, { passive: true });
            rect = null;
            frame();

            expect(actions()).toEqual(['open', 'place', 'close']);
            expect(cancelled).toBe(1);
        });

        it('hides an embed nobody drives when something is over it', async () => {
            await open(ALL, { passive: true });
            cover = dom.window.document.getElementById('veil');
            frame();

            expect(sent()[2]).toMatchObject({ action: 'place', hidden: true });
        });

        it('closes the video when its element leaves the document', async () => {
            await open(ALL);
            element.remove();
            frame();

            expect(actions()).toEqual(['open', 'place', 'close']);
            expect(cancelled).toBe(1);
        });

        it('stops measuring once the player is closed', async () => {
            await open(ALL);
            answer('closed');
            expect(cancelled).toBe(1);
        });

        it('stops measuring once the host refuses it, and not for a click the browser wants', async () => {
            await open(ALL);
            answer('error', { code: 'play_blocked', fatal: false });
            expect(cancelled).toBe(0);
            answer('error', { code: 'blocked', fatal: true });
            expect(cancelled).toBe(1);
        });

        /** No frame to put it over, or no room: the host shows it where it shows any other. */
        it('stops measuring when the host says the player is not in the page after all', async () => {
            const media = await open(ALL);
            answer('ready', { inline: true });
            expect(cancelled).toBe(0);
            answer('ready');

            expect(media?.inline).toBe(false);
            expect(cancelled).toBe(1);
        });

        it('opens it as any other when the element is not in the document', async () => {
            element.remove();
            const media = await open(ALL);

            expect(media?.inline).toBe(false);
            expect(sent()[0].hidden).toBeUndefined();
            expect(actions()).toEqual(['open']);
            expect(frames).toEqual([]);
        });

        /** Pressed in a box that has no box: there is nowhere in the page to show it. */
        it('opens an embed nobody drives as any other while its box has no box', async () => {
            rect = null;
            const media = await open(ALL, { passive: true });

            expect(media?.inline).toBe(false);
            expect(sent()[0].hidden).toBeUndefined();
            expect(frames).toEqual([]);
        });
    });

    /** A host from before a driven video had a place: it is sent what it was always sent. */
    describe('with a host that only places an embed nobody drives', () => {
        it('gives such an embed its rectangle and follows it, with a rectangle and nothing else', async () => {
            const media = await open(SLOTS, { passive: true });
            expect(media?.inline).toBe(true);
            expect(sent()[0]).toMatchObject({ action: 'open', passive: true, slot: rect });
            expect(sent()[0]).not.toHaveProperty('hidden');
            expect(sent()[0]).not.toHaveProperty('element');

            frame();
            expect(actions()).toEqual(['open']);
            // Covered: such a host cannot be told, and the player stays where it is.
            cover = dom.window.document.getElementById('veil');
            frame();
            rect = { left: 40, top: -5, width: 400, height: 225 };
            frame();
            expect(sent().slice(1)).toEqual([
                { type: 'exe-media', v: 1, action: 'place', playbackId: sent()[0].playbackId, slot: rect },
            ]);

            rect = null;
            frame();
            expect(actions()).toEqual(['open', 'place', 'close']);
        });

        it('opens a video that is driven beside the content, as it always did', async () => {
            const media = await open(SLOTS, { controls: false });

            expect(media?.inline).toBe(false);
            expect(Object.keys(sent()[0]).sort()).toEqual(OPEN_FIELDS);
            expect(sent()[0].slot).toBeUndefined();
            expect(actions()).toEqual(['open']);
            expect(frames).toEqual([]);
        });
    });

    for (const passive of [true, undefined]) {
        it(`is opened beside the content by a host that places nothing${passive ? ', driven or not' : ''}`, async () => {
            const media = await open(undefined, { passive });

            expect(media?.inline).toBe(false);
            expect(sent()[0].slot).toBeUndefined();
            expect(sent()[0]).not.toHaveProperty('hidden');
            expect(actions()).toEqual(['open']);
            expect(frames).toEqual([]);
        });
    }
});

describe('announcing', () => {
    it('says hello to the parent as soon as a session is wanted', () => {
        void bridge.session();

        expect(posted).toHaveLength(1);
        expect(posted[0].message).toMatchObject({ type: 'exe-media', v: 1, action: 'hello', helloId: 'h1' });
    });

    /** The opaque origin has no stable value to address; the host authenticates by identity. */
    it('posts with a wildcard target, because an opaque child has no origin to name', () => {
        void bridge.session();

        expect(posted[0].target).toBe('*');
    });

    it('announces once however many callers ask', async () => {
        void bridge.session();
        void bridge.session();
        void bridge.session();

        expect(posted).toHaveLength(1);
    });

    it('gives up quietly when there is no parent to talk to', async () => {
        const alone = createMediaBridge({
            win: { parent: undefined, addEventListener: () => {}, removeEventListener: () => {} } as never,
            createHelloId: () => 'h1',
            setTimeout: () => null,
        });

        expect(await alone.session()).toBeNull();
    });
});

/**
 * A package opened where nothing hosts it — another LMS, a sandboxed tab of its own — has
 * a parent that will never answer. The caller must hear `null`, not silence.
 */
describe('when no host answers', () => {
    it('gives up after a bounded wait', async () => {
        const pending = bridge.session();
        expect(waits.map(wait => wait.ms)).toEqual([DEFAULT_HELLO_TIMEOUT_MS]);

        waits[0].handler();

        expect(await pending).toBeNull();
        expect(listeners).toHaveLength(0);
    });

    it('tells whoever asked to open something that there is nobody to open it', async () => {
        const opening = bridge.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' });
        waits[0].handler();

        expect(await opening).toBeNull();
    });

    /** A host may have arrived since: an editor that re-attached, a page that finished loading. */
    it('announces afresh for the next caller', async () => {
        const first = bridge.session();
        waits[0].handler();
        await first;

        const second = bridge.session();
        expect(posted).toHaveLength(2);
        welcome((posted[1].message as { helloId: string }).helloId);

        expect(await second).not.toBeNull();
    });

    it('does not undo a session that was made in time', async () => {
        const pending = bridge.session();
        welcome();
        waits[0].handler();

        expect(await pending).not.toBeNull();
        expect(await bridge.session()).not.toBeNull();
        expect(posted).toHaveLength(1);
    });
});

describe('pairing', () => {
    it('resolves the session when the parent answers with a port', async () => {
        const pending = bridge.session();
        welcome();

        expect(await pending).not.toBeNull();
    });

    /** Identity, not origin — the same anchor as everywhere else in this subsystem. */
    it('ignores a welcome from a window that is not the parent', async () => {
        const pending = bridge.session();
        welcome(helloId(), { impostor: true });

        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
    });

    it('ignores a welcome addressed to a different announcement', async () => {
        const pending = bridge.session();
        welcome('some-other-id');

        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
    });

    /** A welcome with no transferred port is not a session; there is nothing to talk over. */
    it('ignores a welcome that carries no port', async () => {
        const pending = bridge.session();
        listeners.forEach(fn =>
            fn({ source: parent, data: { type: 'exe-media', v: 1, action: 'welcome', helloId: helloId() }, ports: [] }),
        );

        let settled = false;
        void pending.then(() => {
            settled = true;
        });
        await Promise.resolve();
        expect(settled).toBe(false);
    });

    it('stops listening once paired', async () => {
        const pending = bridge.session();
        welcome();
        await pending;

        expect(listeners).toHaveLength(0);
    });
});

describe('opening media', () => {
    it('hands back a controller that drives the host', async () => {
        const opening = bridge.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' });
        welcome();
        const media = await opening;

        expect(media).not.toBeNull();
        expect((hostPort().posted[0] as { action: string }).action).toBe('open');
    });

    it('carries the start time and autoplay the caller asked for', async () => {
        const opening = bridge.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ', start: 30, autoplay: true });
        welcome();
        await opening;

        expect(hostPort().posted[0]).toMatchObject({ action: 'open', start: 30, autoplay: true });
    });

    it('returns nothing when there is no host to open against', async () => {
        const alone = createMediaBridge({
            win: { parent: undefined, addEventListener: () => {}, removeEventListener: () => {} } as never,
            createHelloId: () => 'h1',
        });

        expect(await alone.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' })).toBeNull();
    });

    /**
     * One player at a time: the host runs a single modal, so a second open supersedes the
     * first and its controller is told, rather than being left reading a frozen clock.
     */
    it('supersedes the previous controller when a second video opens', async () => {
        const first = await (async () => {
            const opening = bridge.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' });
            welcome();
            return opening;
        })();
        const closed: unknown[] = [];
        first?.on('closed', event => closed.push(event));

        await bridge.openMedia({ provider: 'vimeo', videoId: '123456789' });

        expect(closed).toHaveLength(1);
        expect(first?.isRetired()).toBe(true);
    });

    /**
     * Two opens in one task, as for two frames a script puts in the page under one press:
     * the second has taken the player by the time the first caller has its controller.
     */
    it('tells the first of two opens made in one task that it was closed', async () => {
        const told: string[] = [];
        const listen = (name: string) => (media: Awaited<ReturnType<MediaBridge['openMedia']>>) =>
            media?.on('closed', () => told.push(name));
        const first = bridge.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' }).then(listen('first'));
        const second = bridge.openMedia({ provider: 'vimeo', videoId: '123456789' }).then(listen('second'));
        welcome();
        await Promise.all([first, second]);

        expect(told).toEqual(['first']);
    });
});

describe('a document that goes away', () => {
    let pagehide: (() => void)[];
    let readyState: string;
    let leaving: MediaBridge;

    beforeEach(() => {
        pagehide = [];
        readyState = 'loading';
        leaving = createMediaBridge({
            win: {
                parent,
                document: {
                    get readyState() {
                        return readyState;
                    },
                },
                addEventListener: (type: string, fn: (event: unknown) => void) => {
                    if (type === 'pagehide') pagehide.push(fn as () => void);
                    else listeners.push(fn);
                },
                removeEventListener: (_t: string, fn: (event: unknown) => void) => {
                    listeners = listeners.filter(l => l !== fn);
                },
            } as never,
            createHelloId: () => 'h1',
            createPlaybackId: () => 'play-1',
            setTimeout: () => null,
        });
    });

    /** The host uses it to tell the load that completes this document from its successor's. */
    it('says in its hello whether it had finished loading', () => {
        void leaving.session();
        expect(posted[0].message).toMatchObject({ action: 'hello', loaded: false });

        readyState = 'complete';
        posted = [];
        const late = createMediaBridge({
            win: {
                parent,
                document: { readyState },
                addEventListener: () => {},
                removeEventListener: () => {},
            } as never,
            createHelloId: () => 'h2',
            setTimeout: () => null,
        });
        void late.session();
        expect(posted[0].message).toMatchObject({ action: 'hello', loaded: true });
    });

    it('closes the video it opened when the page is left', async () => {
        const opening = leaving.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' });
        welcome('h1');
        await opening;

        pagehide.forEach(fn => fn());

        expect(hostPort().posted.map(m => (m as { action: string }).action)).toEqual(['open', 'close']);
        expect(hostPort().posted[0]).toMatchObject({ playbackId: 'play-1' });
    });

    it('listens for the page leaving once, however many videos were opened', async () => {
        const opening = leaving.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' });
        welcome('h1');
        await opening;
        await leaving.openMedia({ provider: 'vimeo', videoId: '123456789' });

        expect(pagehide).toHaveLength(1);
    });
});
