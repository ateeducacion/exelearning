import { beforeEach, describe, expect, it } from 'bun:test';
import { createMediaBridge, type MediaBridge } from './media-child';
import { attachMediaHost } from './media-host';
import { createMediaPanel } from './panel';
import type { MediaController } from './controller';

/**
 * Both halves together, over one channel: what one video sees when another replaces it.
 *
 * Each half is tested on its own, and each was correct on its own. The defect lived
 * between them: one port carries every video a document opens, and the host answers
 * asynchronously — so an event the host had already sent for video A arrived after the
 * content had handed the port to video B. B's first event was then A's `closed`, and B's
 * clock was fed A's time.
 *
 * The channel here delivers only when told to, which is what makes "already in flight"
 * something a test can arrange instead of hope for.
 */
interface QueuedPort {
    onmessage: ((event: { data: unknown }) => void) | null;
    postMessage(message: unknown): void;
    start(): void;
    close(): void;
}

let queue: (() => void)[];
let hostListeners: ((event: unknown) => void)[];
let childListeners: Record<string, ((event: unknown) => void)[]>;
let frames: StubNode[];
let mount: StubNode;
let bridge: MediaBridge;

interface StubNode {
    tag: string;
    attrs: Record<string, string>;
    style: Record<string, string>;
    className: string;
    textContent: string;
    hidden: boolean;
    children: StubNode[];
    listeners: Record<string, ((event?: unknown) => void)[]>;
    removed: boolean;
    contentWindow: { postMessage(message: unknown, target: string): void };
}

function node(tag: string): StubNode {
    const created = {
        tag,
        attrs: {} as Record<string, string>,
        style: {} as Record<string, string>,
        className: '',
        textContent: '',
        hidden: false,
        children: [] as StubNode[],
        listeners: {} as Record<string, ((event?: unknown) => void)[]>,
        removed: false,
        contentWindow: { postMessage: () => {} },
        setAttribute(name: string, value: string) {
            created.attrs[name] = value;
        },
        removeAttribute(name: string) {
            delete created.attrs[name];
        },
        addEventListener(type: string, fn: (event?: unknown) => void) {
            created.listeners[type] = [...(created.listeners[type] ?? []), fn];
        },
        appendChild(child: StubNode) {
            created.children.push(child);
            (child as unknown as { parentNode: unknown }).parentNode = {
                removeChild: () => {
                    child.removed = true;
                },
            };
        },
        remove() {
            created.removed = true;
        },
    };
    if (tag === 'iframe') frames.push(created);
    return created;
}

/** A channel whose two ends only hear each other when `flush()` runs. */
function queuedChannel(): { port1: QueuedPort; port2: QueuedPort } {
    const make = (other: () => QueuedPort): QueuedPort => ({
        onmessage: null,
        postMessage: message => queue.push(() => other().onmessage?.({ data: message })),
        start() {},
        close() {},
    });
    const channel = {} as { port1: QueuedPort; port2: QueuedPort };
    channel.port1 = make(() => channel.port2);
    channel.port2 = make(() => channel.port1);
    return channel;
}

/** Deliver everything in flight, including what delivering it puts in flight. */
function flush(): void {
    while (queue.length) queue.shift()?.();
}

const livePlayer = () => frames.filter(frame => !frame.removed).at(-1) as StubNode;

/** Speak as the YouTube player in the given frame would. */
function fromPlayer(frame: StubNode, payload: unknown): void {
    hostListeners.forEach(fn =>
        fn({ source: frame.contentWindow, origin: 'https://www.youtube-nocookie.com', data: JSON.stringify(payload) }),
    );
}

function record(media: MediaController): string[] {
    const seen: string[] = [];
    for (const name of ['ready', 'play', 'pause', 'ended', 'timeupdate', 'closed', 'error']) {
        media.on(name, payload => {
            const detail = payload as { currentTime?: number; superseded?: boolean };
            seen.push(
                name === 'timeupdate'
                    ? `timeupdate:${detail.currentTime}`
                    : detail.superseded
                      ? `${name}:superseded`
                      : name,
            );
        });
    }
    return seen;
}

beforeEach(() => {
    queue = [];
    hostListeners = [];
    childListeners = {};
    frames = [];
    mount = node('div');

    const hostWindow = {
        addEventListener: (_type: string, fn: (event: unknown) => void) => hostListeners.push(fn),
        removeEventListener: () => {},
    };
    // What the host sees as the content frame's window, and what the content sees as its
    // parent. Window messages are synchronous here: only the PORT has to be asynchronous
    // for the race to exist.
    const contentWindow = {
        postMessage: (data: unknown, _target: string, transfer?: unknown[]) =>
            (childListeners.message ?? []).forEach(fn => fn({ source: parent, data, ports: transfer })),
    };
    const parent = {
        postMessage: (data: unknown) => hostListeners.forEach(fn => fn({ source: contentWindow, data })),
    };

    attachMediaHost({
        contentWindow: contentWindow as never,
        doc: { createElement: node } as never,
        win: hostWindow as never,
        origin: 'https://lms.example',
        translate: key => key,
        createChannel: () => queuedChannel() as never,
        createSurface: surface => createMediaPanel({ ...surface, mount } as never),
        // Never fires: nothing here is about a refused resume.
        setTimeout: () => 0,
        clearTimeout: () => {},
    });

    let ids = 0;
    bridge = createMediaBridge({
        win: {
            parent,
            document: { readyState: 'complete' },
            addEventListener: (type: string, fn: (event: unknown) => void) => {
                childListeners[type] = [...(childListeners[type] ?? []), fn];
            },
            removeEventListener: (type: string, fn: (event: unknown) => void) => {
                childListeners[type] = (childListeners[type] ?? []).filter(l => l !== fn);
            },
        } as never,
        createHelloId: () => `hello-${(ids += 1)}`,
        createPlaybackId: () => `play-${(ids += 1)}`,
    });
});

describe('one video replacing another', () => {
    it('closes A once and gives B only B’s events, whatever A still had in flight', async () => {
        const a = (await bridge.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' })) as MediaController;
        const seenByA = record(a);
        flush();
        const playerA = livePlayer();

        fromPlayer(playerA, { event: 'onReady' });
        fromPlayer(playerA, { event: 'infoDelivery', info: { currentTime: 41, duration: 120, playerState: 1 } });
        flush();
        expect(seenByA).toEqual(['ready', 'timeupdate:41', 'play']);

        // A is still reporting when the learner starts B: these are sent, not yet heard.
        fromPlayer(playerA, { event: 'infoDelivery', info: { currentTime: 42, duration: 120 } });

        const b = (await bridge.openMedia({ provider: 'youtube', videoId: 'dQw4w9WgXcQ' })) as MediaController;
        const seenByB = record(b);
        flush();
        const playerB = livePlayer();

        expect(playerA.removed).toBe(true);
        expect(playerB).not.toBe(playerA);

        fromPlayer(playerB, { event: 'onReady' });
        fromPlayer(playerB, { event: 'infoDelivery', info: { currentTime: 3, duration: 60, playerState: 1 } });
        flush();

        expect(seenByA.filter(name => name.startsWith('closed'))).toEqual(['closed:superseded']);
        expect(seenByA).toEqual(['ready', 'timeupdate:41', 'play', 'closed:superseded']);
        expect(seenByB).toEqual(['ready', 'timeupdate:3', 'play']);
    });

    it('retires the old player even when its replacement is blocked', async () => {
        const video = (await bridge.openMedia({
            provider: 'dailymotion',
            videoId: 'x8abcd1',
            passive: true,
        })) as MediaController;
        const seen = record(video);
        flush();
        const player = livePlayer();
        const blocked = (await bridge.openMedia({ url: 'https://lms.example/map' })) as MediaController;
        const result = record(blocked);
        flush();
        expect(seen).toEqual(['ready', 'closed:superseded']);
        expect(result).toEqual(['error']);
        expect(player.removed).toBe(true);
    });

    it('gives each open an id of its own, unlike the document’s', async () => {
        const a = (await bridge.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' })) as MediaController;
        const b = (await bridge.openMedia({ provider: 'youtube', videoId: 'dQw4w9WgXcQ' })) as MediaController;

        expect(a.playbackId()).toBe('play-2');
        expect(b.playbackId()).toBe('play-3');
        expect(a.playbackId()).not.toBe('hello-1');
    });

    it('still tells the content when the learner closes the video that is playing', async () => {
        const a = (await bridge.openMedia({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' })) as MediaController;
        const seenByA = record(a);
        flush();

        const closeButton = mount.children[0].children[0].children.find(
            child => child.className === 'exe-media-panel__close',
        ) as StubNode;
        closeButton.listeners.click.forEach(fn => fn());
        flush();

        expect(seenByA).toEqual(['closed']);
        expect(livePlayer()).toBeUndefined();
    });
});
