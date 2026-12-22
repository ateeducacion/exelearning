import { beforeEach, describe, expect, it } from 'bun:test';
import {
    attachMediaHost,
    type AttachedMediaHost,
    DEFAULT_PLAY_GRACE_MS,
    DEFAULT_READY_GRACE_MS,
    type MediaHostOptions,
} from './media-host';

/**
 * The assembly: session → command dispatch → panel + player adapter → events back.
 *
 * Everything it composes is tested on its own, so what matters here is the wiring and the
 * lifecycle — particularly that opening a second video does not leave the first one's
 * player, panel or listeners behind, which is the failure that produces two videos
 * playing at once.
 */
interface StubNode {
    tag: string;
    attrs: Record<string, string>;
    style: Record<string, string>;
    className: string;
    textContent: string;
    children: StubNode[];
    listeners: Record<string, ((event?: unknown) => void)[]>;
    removed: boolean;
    focused: number;
    /** Set by the panel on its Play control. */
    hidden?: boolean;
}

interface StubPort {
    posted: unknown[];
    onmessage: ((event: { data: unknown }) => void) | null;
    postMessage(message: unknown): void;
    start(): void;
    close(): void;
}

let nodes: StubNode[];
let ports: { port1: StubPort; port2: StubPort }[];
let winListeners: ((event: unknown) => void)[];
let removedWinListeners: number;
let playerPosts: { message: unknown; target: string }[];
let contentPosts: { message: unknown; transfer?: unknown[] }[];
let host: AttachedMediaHost;

const contentWindow = {
    postMessage: (message: unknown, _t: string, transfer?: unknown[]) => contentPosts.push({ message, transfer }),
};

function node(tag: string): StubNode {
    const created: StubNode = {
        tag,
        attrs: {},
        style: {},
        className: '',
        textContent: '',
        children: [],
        listeners: {},
        removed: false,
        focused: 0,
    };
    Object.assign(created, {
        setAttribute: (name: string, value: string) => {
            created.attrs[name] = value;
        },
        removeAttribute: (name: string) => {
            delete created.attrs[name];
        },
        focus: () => {
            created.focused += 1;
        },
        addEventListener: (type: string, fn: (event?: unknown) => void) => {
            created.listeners[type] = [...(created.listeners[type] ?? []), fn];
        },
        appendChild: (child: StubNode) => {
            created.children.push(child);
            (child as unknown as { parentNode: unknown }).parentNode = {
                removeChild: () => {
                    child.removed = true;
                },
            };
        },
        remove: () => {
            created.removed = true;
        },
        contentWindow: { postMessage: (message: unknown, target: string) => playerPosts.push({ message, target }) },
    });
    nodes.push(created);
    return created;
}

function makePort(): StubPort {
    const port: StubPort = {
        posted: [],
        onmessage: null,
        postMessage: message => port.posted.push(message),
        start: () => {},
        close: () => {},
    };
    return port;
}

const byClass = (className: string) => nodes.filter(n => n.className === className);
const players = () => nodes.filter(n => n.tag === 'iframe');
const closeButton = () => byClass('exe-media-panel__close').at(-1) as StubNode;
const lastPort = () => ports[ports.length - 1].port1;
const sentToContent = () => lastPort().posted as { action: string; [k: string]: unknown }[];
const actionsToContent = () => sentToContent().map(m => m.action);

const hello = (helloId = 'h1', extra: Record<string, unknown> = {}) =>
    winListeners.forEach(fn =>
        fn({ source: contentWindow, data: { type: 'exe-media', v: 1, action: 'hello', helloId, ...extra } }),
    );
const command = (data: Record<string, unknown>) =>
    lastPort().onmessage?.({ data: { type: 'exe-media', v: 1, ...data } });
const openYoutube = (extra: Record<string, unknown> = {}) =>
    command({ action: 'open', provider: 'youtube', videoId: 'aqz-KE-bpKQ', ...extra });
/** Deliver a message from the current player frame, as the provider would. */
const fromPlayer = (payload: unknown) => {
    const frame = players()[players().length - 1] as unknown as { contentWindow: unknown };
    winListeners.forEach(fn =>
        fn({ source: frame.contentWindow, origin: 'https://www.youtube-nocookie.com', data: JSON.stringify(payload) }),
    );
};

beforeEach(() => {
    nodes = [];
    ports = [];
    winListeners = [];
    removedWinListeners = 0;
    playerPosts = [];
    contentPosts = [];

    host = attach();
});

/** Attach a host over the stubs; `extra` is what a particular test is about. */
function attach(extra: Partial<MediaHostOptions> = {}): AttachedMediaHost {
    return attachMediaHost({
        contentWindow: contentWindow as never,
        doc: { createElement: node, body: node('body-root') as never } as never,
        win: {
            addEventListener: (_t: string, fn: (event: unknown) => void) => winListeners.push(fn),
            removeEventListener: () => {
                removedWinListeners += 1;
            },
        } as never,
        origin: 'https://lms.example',
        translate: key => key,
        createChannel: () => {
            const channel = { port1: makePort(), port2: makePort() };
            ports.push(channel);
            return channel as never;
        },
        // No real clock in a test: the ones that are about time bring their own.
        setTimeout: () => null,
        clearTimeout: () => {},
        ...extra,
    });
}

describe('pairing', () => {
    it('answers a hello with a welcome and a transferred port', () => {
        hello();

        expect(contentPosts).toHaveLength(1);
        expect(contentPosts[0].message).toMatchObject({ action: 'welcome', helloId: 'h1' });
        expect(contentPosts[0].transfer).toHaveLength(1);
    });

    it('opens no player until asked to', () => {
        hello();

        expect(players()).toHaveLength(0);
        expect(byClass('exe-media-panel')).toHaveLength(0);
    });
});

describe('opening a video', () => {
    beforeEach(() => {
        hello();
        openYoutube();
    });

    /** A host that gave no container still gets a player, and never a dialog over the content. */
    it('puts a player in a panel floating on the page, and no dialog', () => {
        expect(nodes.filter(n => n.tag === 'dialog')).toHaveLength(0);
        expect(byClass('exe-media-float')).toHaveLength(1);
        expect(players()).toHaveLength(1);
        expect(players()[0].attrs.src).toContain('youtube-nocookie.com/embed/aqz-KE-bpKQ');
    });

    /** An activity is driving this one: the learner stays where the activity is. */
    it('leaves focus where it was', () => {
        expect(byClass('exe-media-panel')[0].focused).toBe(0);
    });

    it('refuses a provider it cannot control, and says so', () => {
        command({ action: 'open', provider: 'dailymotion', videoId: 'x8abcd1' });

        expect(actionsToContent()).toContain('error');
        expect(players()).toHaveLength(1); // the youtube one, untouched
    });

    /** Malformed commands are refused by the protocol before reaching any of this. */
    it('ignores an open with an id that is not the provider’s', () => {
        const before = players().length;
        command({ action: 'open', provider: 'youtube', videoId: '../../evil' });

        expect(players()).toHaveLength(before);
    });
});

describe('relaying player events to the content', () => {
    beforeEach(() => {
        hello();
        openYoutube();
    });

    it('reports ready, playback and errors', () => {
        fromPlayer({ event: 'onReady' });
        fromPlayer({ event: 'onStateChange', info: 1 });
        fromPlayer({ event: 'onStateChange', info: 2 });
        fromPlayer({ event: 'onStateChange', info: 0 });
        fromPlayer({ event: 'onError', info: 150 });

        expect(actionsToContent()).toEqual(['ready', 'play', 'pause', 'ended', 'error']);
    });

    /**
     * Event-driven rather than polled: the provider volunteers the time, so a timer would
     * only re-emit an unchanged cached value.
     */
    it('reports time as the player volunteers it, with no timer', () => {
        fromPlayer({ event: 'infoDelivery', info: { currentTime: 42.5, duration: 300 } });

        const update = sentToContent().find(m => m.action === 'timeupdate');
        expect(update).toMatchObject({ currentTime: 42.5, duration: 300 });
    });

    it('never emits a time update before a duration is known', () => {
        fromPlayer({ event: 'infoDelivery', info: { currentTime: 5 } });

        expect(actionsToContent()).not.toContain('timeupdate');
    });
});

describe('commanding the player', () => {
    beforeEach(() => {
        hello();
        openYoutube();
        players()[0].listeners.load?.forEach(fn => fn());
        playerPosts.length = 0;
    });

    it('forwards playback commands in the provider dialect', () => {
        command({ action: 'play' });
        command({ action: 'pause' });
        command({ action: 'seek', t: 12.5 });
        command({ action: 'mute' });
        command({ action: 'unmute' });

        expect(playerPosts.map(p => JSON.parse(p.message as string).func)).toEqual([
            'playVideo',
            'pauseVideo',
            'seekTo',
            'mute',
            'unMute',
        ]);
    });

    /** The closed vocabulary has no question in it: the time is in `timeupdate`. */
    it('answers nothing to a command it does not know', () => {
        const before = sentToContent().length;

        command({ action: 'getCurrentTime' });

        expect(sentToContent()).toHaveLength(before);
    });
});

describe('presentation', () => {
    beforeEach(() => {
        hello();
        openYoutube();
    });

    /** Nothing covers the content, so there is nothing to take out of its way. */
    it('has no way to hide the player short of closing it', () => {
        command({ action: 'hide' });

        expect(actionsToContent()).not.toContain('closed');
        expect(players()[0].removed).toBe(false);
    });

    it('reports a close when the content asks for one', () => {
        command({ action: 'close' });

        expect(actionsToContent()).toContain('closed');
        expect(players()[0].removed).toBe(true);
    });

    /** The learner closing the panel must reach the iDevice, or its clock keeps running. */
    it('reports a close when the learner dismisses the panel', () => {
        closeButton().listeners.click.forEach(fn => fn());

        expect(actionsToContent()).toContain('closed');
        expect(players()[0].removed).toBe(true);
    });
});

/**
 * An ordinary embed: the learner pressed Play on what the author embedded, and nobody is
 * going to drive the player but them.
 */
describe('showing something nobody will drive', () => {
    let timers: number[];

    beforeEach(() => {
        host.detach();
        winListeners = [];
        timers = [];
        host = attach({ setTimeout: (_handler, ms) => timers.push(ms) });
        hello();
    });

    const openPassive = (extra: Record<string, unknown> = {}) =>
        command({ action: 'open', provider: 'dailymotion', videoId: 'x8abcd1', passive: true, ...extra });

    it('shows a provider it can display but not control, from the registry’s own address', () => {
        openPassive({ playbackId: 'p1' });

        expect(players()).toHaveLength(1);
        expect(players()[0].attrs.src).toBe('https://www.dailymotion.com/embed/video/x8abcd1');
        expect(sentToContent()).toEqual([expect.objectContaining({ action: 'ready', playbackId: 'p1' })]);
    });

    /** That frame will never speak, so waiting to hear from it would always end in an error. */
    it('does not wait to hear from a frame that cannot speak', () => {
        openPassive();

        expect(timers).toEqual([]);
    });

    it('takes the learner to the panel, for a provider it can control too', () => {
        openPassive();
        expect(byClass('exe-media-panel').at(-1)?.focused).toBe(1);

        openYoutube({ passive: true, autoplay: true });
        expect(byClass('exe-media-panel').at(-1)?.focused).toBe(1);
        // Driven like any other, so its errors and a refused autoplay are still noticed.
        expect(players().at(-1)?.attrs.src).toContain('enablejsapi=1');
        expect(timers).toContain(DEFAULT_READY_GRACE_MS);
    });

    it('shows an embed the registry has no name for, by its address', () => {
        command({ action: 'open', url: 'https://maps.example/embed?x=1' });

        expect(players()[0].attrs.src).toBe('https://maps.example/embed?x=1');
        expect(actionsToContent()).toEqual(['ready']);
    });

    it('closes like any other, on the learner’s click, and hands focus back to the content', () => {
        const frame = node('iframe');
        host.detach();
        winListeners = [];
        const later: (() => void)[] = [];
        host = attach({
            frame: Object.assign(frame, { removeEventListener: () => {} }) as never,
            setTimeout: handler => later.push(handler),
        });
        hello();
        openPassive();

        closeButton().listeners.click.forEach(fn => fn());

        expect(actionsToContent()).toEqual(['ready', 'closed']);
        // Not inside the click itself: Firefox would ignore it there.
        expect(frame.focused).toBe(0);
        for (const run of later) run();
        expect(frame.focused).toBe(1);
    });
});

/** What may be shown is this page's decision. The content asks, and is told. */
describe('what this host will show', () => {
    const refusals = () => sentToContent().filter(m => m.action === 'error');

    function attachWith(policy: MediaHostOptions['policy']): void {
        host.detach();
        winListeners = [];
        host = attach({ policy });
        hello();
    }

    it('refuses an address on its own site, and anything that is not an unrelated https page', () => {
        attachWith(undefined);
        for (const url of ['https://lms.example/admin', 'https://files.lms.example/x', 'http://example.com/x', '/x']) {
            command({ action: 'open', url, playbackId: 'p9' });
        }

        expect(players()).toHaveLength(0);
        expect(refusals()).toHaveLength(4);
        expect(refusals()[0]).toMatchObject({ code: 'blocked', fatal: true, playbackId: 'p9' });
    });

    it('shows only registry providers in strict mode', () => {
        attachWith({ strict: true });
        command({ action: 'open', url: 'https://maps.example/embed' });
        expect(players()).toHaveLength(0);
        expect(refusals()).toEqual([expect.objectContaining({ code: 'blocked' })]);

        command({ action: 'open', url: 'https://www.dailymotion.com/embed/video/x8abcd1?autoplay=1' });
        expect(players()[0].attrs.src).toBe('https://www.dailymotion.com/embed/video/x8abcd1');
    });

    /** An administrator took a provider's hosts off the list: it is off, however it is asked for. */
    it('refuses a provider whose hosts are not on its list, driven or not', () => {
        attachWith({ strict: true, allowlist: ['player.vimeo.com'] });
        openYoutube();
        openYoutube({ passive: true });
        command({ action: 'open', url: 'https://www.youtube.com/embed/aqz-KE-bpKQ' });

        expect(players()).toHaveLength(0);
        expect(refusals().map(m => m.code)).toEqual(['blocked', 'blocked', 'blocked']);
    });

    it('leaves what is playing alone when it refuses the next thing', () => {
        attachWith({ strict: true });
        openYoutube();
        command({ action: 'open', url: 'https://maps.example/embed' });

        expect(players()).toHaveLength(1);
        expect(players()[0].removed).toBe(false);
    });

    /**
     * The content's own link opens a tab that inherits the content's sandbox, where a
     * provider's page does not load. A link on this page opens an ordinary tab.
     */
    describe('and where else it can be seen', () => {
        const links = () => byClass('exe-media-panel__link').filter(link => !panelOf(link).removed);
        const panelOf = (link: StubNode) =>
            byClass('exe-media-panel').find(p => p.children[0].children.includes(link)) as StubNode;
        const said = (panel: StubNode) => panel.children[0].children[0].textContent;
        const notices = () => byClass('exe-media-panel').filter(panel => !panel.removed && said(panel) !== '');

        it('links a provider’s video to the provider’s own page for it', () => {
            attachWith(undefined);
            openYoutube();

            expect(links().map(link => link.attrs.href)).toEqual(['https://www.youtube.com/watch?v=aqz-KE-bpKQ']);
        });

        /**
         * A link in this page's own chrome is this page vouching for where it leads. So it
         * leads to a provider's own page, rebuilt from the id, and never to an address the
         * content chose: that one stays a link in the content.
         */
        it('puts no link of its own under an address the content chose', () => {
            attachWith(undefined);
            command({ action: 'open', url: 'https://maps.example/embed?x=1' });

            expect(players()).toHaveLength(1);
            expect(links()).toEqual([]);
        });

        it('links to the provider’s page when a provider’s player was asked for by its address', () => {
            attachWith(undefined);
            command({ action: 'open', url: 'https://www.youtube.com/embed/aqz-KE-bpKQ?autoplay=1&list=x' });

            expect(links().map(link => link.attrs.href)).toEqual(['https://www.youtube.com/watch?v=aqz-KE-bpKQ']);
        });

        it('says so, with the link, when it will not show a provider it knows', () => {
            attachWith({ strict: true, allowlist: ['vimeo.com'] });
            openYoutube();

            expect(players()).toHaveLength(0);
            expect(notices()).toHaveLength(1);
            expect(said(notices()[0])).toBe('This content cannot be shown here.');
            expect(links().map(link => link.attrs.href)).toEqual(['https://www.youtube.com/watch?v=aqz-KE-bpKQ']);
            // Nothing is playing, so closing it is nobody's news.
            closeButton().listeners.click.forEach(fn => fn());
            expect(refusals()).toHaveLength(1);
            expect(actionsToContent()).toEqual(['error']);
        });

        it('says nothing about an address it would not link to either', () => {
            attachWith({ strict: true });
            command({ action: 'open', url: 'https://lms.example/admin' });
            command({ action: 'open', url: 'javascript:alert(1)' });
            command({ action: 'open', url: 'https://maps.example/embed' });

            expect(refusals()).toHaveLength(3);
            expect(byClass('exe-media-panel')).toHaveLength(0);
        });

        it('takes the notice away when the next thing is asked for, and when it leaves', () => {
            attachWith({ strict: true, allowlist: ['vimeo.com'] });
            openYoutube();
            command({ action: 'open', provider: 'dailymotion', videoId: 'x8abc12', passive: true });
            expect(notices()).toHaveLength(1);
            expect(links().map(link => link.attrs.href)).toEqual(['https://www.dailymotion.com/video/x8abc12']);

            command({ action: 'open', provider: 'vimeo', videoId: '123456789' });
            expect(notices()).toHaveLength(0);

            openYoutube();
            host.detach();
            expect(notices()).toHaveLength(0);
        });
    });
});

describe('one video at a time', () => {
    /**
     * The failure this prevents is two players sounding at once: opening a second video
     * must discard the first one's player and panel, not stack another on top.
     */
    it('discards the previous player and panel when a second video opens', () => {
        hello();
        openYoutube();
        const first = { player: players()[0], dialog: byClass('exe-media-float')[0] };

        command({ action: 'open', provider: 'vimeo', videoId: '123456789' });

        expect(first.player.removed).toBe(true);
        expect(first.dialog.removed).toBe(true);
        expect(players()).toHaveLength(2);
        expect(players()[1].attrs.src).toContain('player.vimeo.com');
    });

    it('discards everything when the content re-announces itself', () => {
        hello('h1');
        openYoutube();
        const first = players()[0];

        hello('h2');

        expect(first.removed).toBe(true);
    });
});

describe('detaching', () => {
    it('stops listening and tears the player down', () => {
        hello();
        openYoutube();

        host.detach();

        expect(players()[0].removed).toBe(true);
        expect(removedWinListeners).toBeGreaterThan(0);
    });

    it('survives being detached twice', () => {
        hello();
        host.detach();
        expect(() => host.detach()).not.toThrow();
    });
});

describe('which playback an event is about', () => {
    it('stamps every event with the id its open carried', () => {
        hello();
        openYoutube({ playbackId: 'play-a' });
        fromPlayer({ event: 'onReady' });
        fromPlayer({ event: 'infoDelivery', info: { currentTime: 4, duration: 60, playerState: 1 } });

        expect(sentToContent().map(m => [m.action, m.playbackId])).toEqual([
            ['ready', 'play-a'],
            ['timeupdate', 'play-a'],
            ['play', 'play-a'],
        ]);
    });

    it('stamps nothing for a content that named no playback', () => {
        hello();
        openYoutube();
        fromPlayer({ event: 'onReady' });

        expect(sentToContent()[0]).not.toHaveProperty('playbackId');
    });

    /**
     * The defect: replacing A closed A's surface, the surface reported `closed`, and by
     * then the port spoke for B — so B's first event was that it had been closed.
     */
    it('says nothing on the wire when one playback replaces another', () => {
        hello();
        openYoutube({ playbackId: 'play-a' });
        openYoutube({ playbackId: 'play-b' });

        expect(actionsToContent()).toEqual([]);
        expect(byClass('exe-media-float')[0].removed).toBe(true);
    });

    it('reports closed for the playback the learner actually closed', () => {
        hello();
        openYoutube({ playbackId: 'play-a' });
        openYoutube({ playbackId: 'play-b' });

        command({ action: 'close' });

        expect(sentToContent()).toEqual([expect.objectContaining({ action: 'closed', playbackId: 'play-b' })]);
    });

    it('tells the content which open could not be played', () => {
        hello();
        command({ action: 'open', provider: 'dailymotion', videoId: 'x8abc12', playbackId: 'play-a' });

        expect(sentToContent()).toEqual([
            expect.objectContaining({ action: 'error', code: 'unsupported_provider', playbackId: 'play-a' }),
        ]);
    });
});

describe('in a container of the host’s own, beside the content', () => {
    let mount: StubNode;
    let timers: { handler: () => void; ms: number; cleared: boolean }[];
    let frameListeners: Record<string, (() => void)[]>;

    const fire = () => timers.filter(timer => !timer.cleared).forEach(timer => timer.handler());
    const panelNode = (className: string): StubNode => nodes.filter(n => n.className === className).at(-1) as StubNode;
    const frameLoads = () => frameListeners.load?.forEach(fn => fn());

    beforeEach(() => {
        host.detach();
        winListeners = [];
        mount = node('div');
        timers = [];
        frameListeners = {};
        host = attach({
            panel: mount as never,
            setTimeout: (handler, ms) => timers[timers.push({ handler, ms, cleared: false }) - 1],
            clearTimeout: handle => {
                (handle as { cleared: boolean }).cleared = true;
            },
            frame: {
                addEventListener: (type, fn) => {
                    frameListeners[type] = [...(frameListeners[type] ?? []), fn];
                },
                removeEventListener: (type, fn) => {
                    frameListeners[type] = (frameListeners[type] ?? []).filter(l => l !== fn);
                },
            },
        });
    });

    it('mounts the player in the host’s container, and floats nothing', () => {
        hello();
        openYoutube();

        expect(byClass('exe-media-float')).toHaveLength(0);
        expect(mount.children[0].className).toBe('exe-media-panel');
        expect(panelNode('exe-media-panel__body').children[0]).toBe(players()[0]);
    });

    /** At a question the iDevice pauses and resumes; it never asks for the video to vanish. */
    it('keeps the same player through pause and play', () => {
        hello();
        openYoutube();
        const player = players()[0];

        command({ action: 'pause' });
        command({ action: 'play' });

        expect(players()).toEqual([player]);
        expect(player.removed).toBe(false);
        expect(mount.children).toHaveLength(1);
    });

    describe('when the browser will not resume on the content’s say-so', () => {
        it('offers the learner a Play button of the host’s own, and says so to the content', () => {
            hello();
            openYoutube({ playbackId: 'play-a' });
            fromPlayer({ event: 'onReady' });
            command({ action: 'play' });
            lastPort().posted.length = 0;

            fire();

            expect(panelNode('exe-media-panel__play').hidden).toBe(false);
            expect(sentToContent()).toEqual([
                expect.objectContaining({ action: 'error', code: 'play_blocked', fatal: false, playbackId: 'play-a' }),
            ]);
        });

        it('plays the same player when that button is pressed', () => {
            hello();
            openYoutube();
            command({ action: 'play' });
            fire();
            playerPosts.length = 0;

            panelNode('exe-media-panel__play').listeners.click.forEach(fn => fn());

            expect(players()).toHaveLength(1);
            expect(playerPosts.map(post => JSON.parse(post.message as string).func)).toEqual(['playVideo']);
            expect(panelNode('exe-media-panel__play').hidden).toBe(true);
        });

        it('offers nothing when the player did start', () => {
            hello();
            openYoutube();
            command({ action: 'play' });
            fromPlayer({ event: 'infoDelivery', info: { playerState: 1 } });

            fire();

            expect(panelNode('exe-media-panel__play').hidden).toBe(true);
            expect(actionsToContent()).not.toContain('error');
        });

        it('withdraws the offer once the video is playing', () => {
            hello();
            openYoutube();
            command({ action: 'play' });
            fire();

            fromPlayer({ event: 'infoDelivery', info: { playerState: 1 } });

            expect(panelNode('exe-media-panel__play').hidden).toBe(true);
        });

        it('stops expecting a play that was followed by a pause', () => {
            hello();
            openYoutube();
            command({ action: 'play' });
            command({ action: 'pause' });

            fire();

            expect(panelNode('exe-media-panel__play').hidden).toBe(true);
        });

        /** A slow network is not a refusal: an autoplay is only overdue once the player is ready. */
        it('counts an autoplaying open from when the player is ready', () => {
            hello();
            openYoutube({ autoplay: true });
            expect(timers.filter(timer => timer.ms === DEFAULT_PLAY_GRACE_MS)).toHaveLength(0);

            fromPlayer({ event: 'onReady' });
            fire();

            expect(panelNode('exe-media-panel__play').hidden).toBe(false);
        });

        it('says nothing about a playback that was replaced while it waited', () => {
            hello();
            openYoutube({ playbackId: 'play-a' });
            command({ action: 'play' });
            const overdue = [...timers];
            openYoutube({ playbackId: 'play-b' });

            for (const timer of overdue) timer.handler();

            expect(actionsToContent()).toEqual([]);
        });
    });

    /**
     * A player that loads says so. One that never does (the network went, the provider
     * is blocked here, the frame holds an error page) says nothing, for ever: the only
     * signal is that nothing came.
     */
    describe('when the player never answers', () => {
        const unanswered = () => timers.filter(timer => timer.ms === DEFAULT_READY_GRACE_MS && !timer.cleared);

        it('tells the content, for the playback it opened, and keeps the surface', () => {
            hello();
            openYoutube({ playbackId: 'play-a' });

            fire();

            expect(sentToContent()).toEqual([
                { type: 'exe-media', v: 1, action: 'error', code: 'no_response', fatal: false, playbackId: 'play-a' },
            ]);
            expect(mount.children).toHaveLength(1);
        });

        it('stops waiting at the first thing the player says', () => {
            hello();
            openYoutube();
            expect(unanswered()).toHaveLength(1);

            fromPlayer({ event: 'onReady' });

            expect(unanswered()).toHaveLength(0);
        });

        it('does not take its own word about a play that did not start for an answer', () => {
            hello();
            openYoutube({ playbackId: 'play-a' });
            command({ action: 'play' });

            for (const ms of [DEFAULT_PLAY_GRACE_MS, DEFAULT_READY_GRACE_MS]) {
                for (const timer of timers.filter(t => t.ms === ms && !t.cleared)) timer.handler();
            }

            expect(sentToContent().map(message => message.code)).toEqual(['play_blocked', 'no_response']);
        });

        it('takes an error for an answer, and passes it on once', () => {
            hello();
            openYoutube();

            fromPlayer({ event: 'onError', info: 150 });
            fire();

            expect(sentToContent().filter(m => m.action === 'error')).toEqual([
                expect.objectContaining({ code: '150', fatal: false }),
            ]);
        });

        it('stops waiting for a player the learner closed', () => {
            hello();
            openYoutube();

            command({ action: 'close' });

            expect(unanswered()).toHaveLength(0);
        });

        it('stops waiting for a player that was replaced', () => {
            hello();
            openYoutube({ playbackId: 'play-a' });
            openYoutube({ playbackId: 'play-b' });

            expect(unanswered()).toHaveLength(1);
        });
    });

    describe('when the content frame loads a document', () => {
        /**
         * The video is outside the document that asked for it. A package's next page must
         * not inherit the previous page's player.
         */
        it('destroys the player of a document that navigated away', () => {
            hello('h1', { loaded: true });
            openYoutube();

            frameLoads();

            expect(players()[0].removed).toBe(true);
            expect(mount.children[0].removed).toBe(true);
        });

        /** A document that announced itself while loading is completed by the next load. */
        it('keeps the player of a document that was still loading when it said hello', () => {
            hello('h1', { loaded: false });
            openYoutube();

            frameLoads();
            expect(players()[0].removed).toBe(false);

            frameLoads();
            expect(players()[0].removed).toBe(true);
        });

        it('does nothing before any document has announced itself', () => {
            expect(() => frameLoads()).not.toThrow();
        });

        it('stops watching the frame when detached', () => {
            host.detach();

            expect(frameListeners.load).toEqual([]);
        });
    });
});
