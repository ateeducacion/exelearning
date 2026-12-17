import { beforeEach, describe, expect, it } from 'bun:test';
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
            media?.place(slot);
            const sent = hostPort().posted as { slot?: unknown; action: string }[];
            expect(sent[0].slot).toEqual(enabled ? slot : undefined);
            expect(sent.map(item => item.action)).toEqual(enabled ? ['open', 'place'] : ['open']);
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
