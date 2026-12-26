import { beforeEach, describe, expect, it } from 'bun:test';
import { createControllerFactory, type ControllerFactory, type MediaPortLike } from './controller';

/**
 * The content-side controller: the API an iDevice drives, serialising neutral calls into
 * validated messages and fanning inbound events back out.
 *
 * The subtle part is not the command surface — it is that a page may hold several bridged
 * videos while the host runs ONE player over ONE transferred port. Whoever opened last
 * owns it, and the previous owner has to be told, or its question clock keeps reading a
 * time that will never advance again.
 */
let posted: unknown[];
let port: MediaPortLike & { started: boolean };
let factory: ControllerFactory;

function makePort() {
    const p = {
        started: false,
        onmessage: null as ((event: { data: unknown }) => void) | null,
        postMessage: (message: unknown) => posted.push(message),
        start: () => {
            p.started = true;
        },
    };
    return p;
}

const sent = () => posted as { action: string; [key: string]: unknown }[];
const actions = () => sent().map(m => m.action);
const deliver = (data: unknown) => port.onmessage?.({ data });
const event = (action: string, extra: Record<string, unknown> = {}) => ({
    type: 'exe-media',
    v: 1,
    action,
    ...extra,
});

beforeEach(() => {
    posted = [];
    port = makePort();
    factory = createControllerFactory();
});

describe('sending commands', () => {
    it('stamps slot updates with the current playback id and stops on replacement', () => {
        const media = factory.create(port, true);
        const slot = { left: 0, top: 5, width: 400, height: 236 };
        media.place({ slot });
        media.open({ provider: 'youtube', videoId: 'aqz-KE-bpKQ', passive: true, slot });
        media.place({ slot: { ...slot, top: 10 } });
        factory.create(port);
        media.place({ slot });
        expect(actions()).toEqual(['open', 'place']);
        expect(sent()[0].slot).toEqual(slot);
        expect(sent()[1].playbackId).toBe(sent()[0].playbackId);
        expect(sent()[1].slot).toEqual({ ...slot, top: 10 });
    });

    it('serialises each neutral call into a versioned, namespaced message', () => {
        const media = factory.create(port);

        media.play();
        media.pause();
        media.seek(12.5);
        media.setMuted(true);
        media.setMuted(false);

        expect(sent()[0]).toMatchObject({ type: 'exe-media', v: 1, action: 'play' });
        expect(actions()).toEqual(['play', 'pause', 'seek', 'mute', 'unmute']);
        expect(sent()[2].t).toBe(12.5);
    });

    it('opens with the provider and id the caller asked for', () => {
        factory.create(port).open({ provider: 'youtube', videoId: 'aqz-KE-bpKQ', start: 30, autoplay: true });

        expect(sent()[0]).toMatchObject({
            action: 'open',
            provider: 'youtube',
            videoId: 'aqz-KE-bpKQ',
            start: 30,
            autoplay: true,
        });
    });

    /**
     * P5, closed. The transferred port is the authorisation, so a token stamped on every
     * command authenticated a channel only two endpoints could reach. It is gone from the
     * wire rather than sent-and-ignored, because nothing lags: the child runtime is
     * plugin-injected and refreshed on every extract, and plugins release with core.
     */
    it('stamps no capability token on the wire', () => {
        factory.create(port).play();

        expect(sent()[0]).not.toHaveProperty('exelearningBridge');
    });

    /**
     * The host checks every command it is sent, and drops what the protocol would reject
     * (`media/session`). Checking the same thing here first only made the page's script
     * bigger: what comes of such a command is the same nothing either way.
     */
    it('leaves a command the protocol would reject for the host to refuse', () => {
        const media = factory.create(port);

        media.seek(-1);
        media.open({ provider: 'evil.example', videoId: 'aqz-KE-bpKQ' });

        expect(actions()).toEqual(['seek', 'open']);
    });

    it('asks for the player to be closed', () => {
        const media = factory.create(port);

        media.close();

        expect(actions()).toEqual(['close']);
    });

    /** An ordinary embed: shown, and driven by nobody but the learner. */
    it('says so when it will not drive what it opens', () => {
        const media = factory.create(port);

        media.open({ provider: 'dailymotion', videoId: 'x8abcd1', passive: true });

        expect(posted[0]).toMatchObject({ action: 'open', provider: 'dailymotion', passive: true });
    });

    it('opens something the registry has no name for by its address, and nothing else with it', () => {
        const media = factory.create(port);

        media.open({ url: 'https://maps.example/embed?x=1' });

        expect(posted[0]).toMatchObject({ action: 'open', url: 'https://maps.example/embed?x=1' });
        expect(posted[0]).not.toHaveProperty('provider');
        expect(posted[0]).not.toHaveProperty('videoId');
        expect(media.playbackId()).not.toBeNull();
    });

    it('binds the port once and starts it', () => {
        factory.create(port);
        factory.create(port);

        expect(port.started).toBe(true);
    });
});

/**
 * A host says what it takes when it welcomes the document. One that puts a passive embed in
 * a slot and no more is sent exactly what it was sent before there was more to say: a field
 * it does not know makes it drop the whole message, and the video with it.
 */
describe('what each host is sent', () => {
    const slot = { left: 40, top: 20, width: 400, height: 225 };
    const VIDEO = { provider: 'youtube', videoId: 'aqz-KE-bpKQ' };
    /** Every field of an `open` as it was sent before a host could take more. */
    const OPEN_FIELDS = 'action autoplay passive playbackId provider slot start type v videoId'.split(' ');
    const placed = (said: Record<string, unknown>) => ({ ...event('place', said), playbackId: sent()[0].playbackId });
    const hosts = {
        none: () => factory.create(port),
        slots: () => factory.create(port, true),
        all: () => factory.create(port, true, true),
    };

    it('asks a host that takes it for the inline surface of a video it will drive, hidden or bare', () => {
        hosts.all().open({ ...VIDEO, autoplay: true, hidden: true, controls: false });

        expect(sent()[0]).toMatchObject({ action: 'open', ...VIDEO, autoplay: true, hidden: true, controls: false });
        expect(sent()[0]).not.toHaveProperty('url');
    });

    it('sends none of it to a host that did not say it takes it', () => {
        for (const host of [hosts.none, hosts.slots]) {
            posted.length = 0;
            const media = host();
            media.open({ ...VIDEO, autoplay: true, slot, hidden: true, controls: false });

            expect(Object.keys(sent()[0]).sort()).toEqual(OPEN_FIELDS);
            // A slot is a passive embed's to such a host, which refuses any other with one.
            expect(sent()[0].slot).toBeUndefined();
            expect(media.inline).toBe(false);
            expect(media.load('dQw4w9WgXcQ')).toBe(false);
            media.place({ slot, hidden: true });
            expect(actions()).toEqual(['open']);
        }
    });

    it('says whether the open asked for the inline surface', () => {
        const media = hosts.all();
        expect(media.inline).toBe(false);
        media.open({ ...VIDEO, hidden: true });
        expect(media.inline).toBe(true);
        media.open({ ...VIDEO });
        expect(media.inline).toBe(false);
        media.open({ ...VIDEO, slot });
        expect(media.inline).toBe(true);
        media.open({ url: 'https://maps.example/embed?x=1' });
        expect(media.inline).toBe(false);

        const old = hosts.slots();
        old.open({ ...VIDEO, passive: true, slot });
        expect(old.inline).toBe(true);
        expect(sent().at(-1)?.slot).toEqual(slot);
    });

    /** The host may still show it elsewhere: it says so when the player is ready. */
    it('takes the word of a host that says more for where the player ended up', () => {
        const media = hosts.all();
        media.open({ ...VIDEO, hidden: true });
        const heard: boolean[] = [];
        media.on('ready', () => heard.push(media.inline));
        deliver(event('ready', { inline: true }));
        deliver(event('ready'));
        expect(heard).toEqual([true, false]);
        media.place({ slot });
        expect(actions()).toEqual(['open']);

        // A host that only takes slots never says, and is taken to have done as it was asked.
        const old = hosts.slots();
        old.open({ ...VIDEO, passive: true, slot });
        deliver(event('ready'));
        expect(old.inline).toBe(true);
    });

    it('says all of where the player is to a host that takes it, and only the rectangle to one that does not', () => {
        const placement = { slot, clip: { ...slot, height: 100 }, holes: [{ ...slot, width: 82 }], through: true };
        const media = hosts.all();
        media.open({ ...VIDEO, hidden: true });
        media.place(placement);
        media.place({ hidden: true });
        expect(sent()[1]).toEqual(placed(placement));
        expect(sent()[2]).toEqual(placed({ hidden: true }));

        posted.length = 0;
        const old = hosts.slots();
        old.open({ ...VIDEO, passive: true, slot });
        old.place(placement);
        old.place({ hidden: true });
        expect(sent().slice(1)).toEqual([placed({ slot })]);
    });

    it('puts another video in the player that is open, where the host can', () => {
        const media = hosts.all();
        expect(media.load('dQw4w9WgXcQ')).toBe(false);
        media.open({ ...VIDEO, hidden: true });

        expect(media.load('dQw4w9WgXcQ', 12.5)).toBe(true);
        expect(sent()[1]).toEqual({
            type: 'exe-media',
            v: 1,
            action: 'load',
            videoId: 'dQw4w9WgXcQ',
            start: 12.5,
            playbackId: sent()[0].playbackId,
        });
    });

    /** Dailymotion plays some videos only in the player their publisher set up. */
    it('names the player an address named to a host that knows of players, and sends any other the address', () => {
        const request = {
            provider: 'dailymotion',
            videoId: 'xc7eaxq',
            passive: true,
            player: 'xtv3w',
            address: 'https://geo.dailymotion.com/player/xtv3w.html?video=xc7eaxq',
        };
        hosts.all().open({ ...request, hidden: true });
        expect(sent()[0]).toMatchObject({ provider: 'dailymotion', videoId: 'xc7eaxq', player: 'xtv3w', hidden: true });
        expect(sent()[0]).not.toHaveProperty('url');
        expect(sent()[0]).not.toHaveProperty('address');

        for (const host of [hosts.none, hosts.slots]) {
            posted.length = 0;
            const media = host();
            media.open({ ...request, slot });
            expect(sent()[0]).toEqual({
                type: 'exe-media',
                v: 1,
                action: 'open',
                url: request.address,
                playbackId: media.playbackId(),
            });
            expect(media.inline).toBe(false);
        }
    });
});

describe('receiving events', () => {
    it('delivers each event to its listeners', () => {
        const media = factory.create(port);
        const seen: unknown[] = [];
        media.on('play', e => seen.push(e));

        deliver(event('play'));

        expect(seen).toHaveLength(1);
    });

    it('stops delivering after off()', () => {
        const media = factory.create(port);
        const seen: unknown[] = [];
        const listener = (e: unknown) => seen.push(e);
        media.on('play', listener).off('play', listener);

        deliver(event('play'));

        expect(seen).toHaveLength(0);
    });

    /** One broken listener must not silence the others, or block the relay. */
    it('keeps relaying when a listener throws', () => {
        const media = factory.create(port);
        const seen: unknown[] = [];
        media.on('play', () => {
            throw new Error('listener blew up');
        });
        media.on('play', e => seen.push(e));

        expect(() => deliver(event('play'))).not.toThrow();
        expect(seen).toHaveLength(1);
    });

    it('drops an event the protocol rejects', () => {
        const media = factory.create(port);
        const seen: unknown[] = [];
        media.on('timeupdate', e => seen.push(e));

        deliver(event('timeupdate', { currentTime: -5, duration: 10 }));
        deliver({ type: 'other', v: 1, action: 'timeupdate', currentTime: 1, duration: 10 });
        deliver(null);

        expect(seen).toHaveLength(0);
    });
});

describe('one active media per page', () => {
    /**
     * The host runs a single player over a single transferred port. Before this rule
     * existed, each new controller overwrote the port's one `onmessage` and silently froze
     * every earlier one — which broke any page with more than one bridged video.
     */
    it('tells the previous owner it was superseded', () => {
        const first = factory.create(port);
        const closed: { superseded?: boolean }[] = [];
        first.on('closed', e => closed.push(e as { superseded?: boolean }));

        factory.create(port);

        expect(closed).toHaveLength(1);
        expect(closed[0].superseded).toBe(true);
    });

    /** Whoever opened it may come to listen after the next video took the player. */
    it('tells of the takeover a listener that comes after it', () => {
        const first = factory.create(port);
        factory.create(port);

        const closed: { superseded?: boolean }[] = [];
        first.on('closed', e => closed.push(e as { superseded?: boolean }));
        first.on('play', () => closed.push({}));

        expect(closed).toEqual([expect.objectContaining({ action: 'closed', superseded: true })]);
    });

    it('routes inbound events to the current owner only', () => {
        const first = factory.create(port);
        const firstSeen: unknown[] = [];
        first.on('play', e => firstSeen.push(e));

        const second = factory.create(port);
        const secondSeen: unknown[] = [];
        second.on('play', e => secondSeen.push(e));

        deliver(event('play'));

        expect(firstSeen).toHaveLength(0);
        expect(secondSeen).toHaveLength(1);
    });

    it('reports which controller is retired', () => {
        const first = factory.create(port);
        const second = factory.create(port);

        expect(first.isRetired()).toBe(true);
        expect(second.isRetired()).toBe(false);
    });

    it('does not supersede itself', () => {
        const media = factory.create(port);
        const closed: unknown[] = [];
        media.on('closed', e => closed.push(e));

        media.play();

        expect(closed).toHaveLength(0);
        expect(media.isRetired()).toBe(false);
    });

    it('sends nothing once retired', () => {
        const first = factory.create(port);
        factory.create(port);
        posted.length = 0;

        first.play();
        first.seek(5);

        expect(posted).toHaveLength(0);
    });
});

describe('one playback per open', () => {
    beforeEach(() => {
        let n = 0;
        factory = createControllerFactory({ createPlaybackId: () => `play-${(n += 1)}` });
    });

    const open = (media: ReturnType<ControllerFactory['create']>) =>
        media.open({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' });

    it('names each open, and names a re-open differently', () => {
        const media = factory.create(port);
        expect(media.playbackId()).toBeNull();

        open(media);
        expect(sent()[0].playbackId).toBe('play-1');
        expect(media.playbackId()).toBe('play-1');

        open(media);
        expect(sent()[1].playbackId).toBe('play-2');
    });

    it('makes ids of its own when none are injected, never the same twice', () => {
        const media = createControllerFactory().create(port);
        open(media);
        open(media);

        expect(sent()[0].playbackId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
        expect(sent()[0].playbackId).not.toBe(sent()[1].playbackId);
    });

    /** The same controller re-opened is still two playbacks: the first one's tail is stale. */
    it('ignores an event stamped for a playback that is no longer the current one', () => {
        const media = factory.create(port);
        const seen: unknown[] = [];
        media.on('timeupdate', payload => seen.push((payload as { currentTime: number }).currentTime));
        media.on('closed', () => seen.push('closed'));

        open(media);
        open(media);
        deliver(event('timeupdate', { currentTime: 41, duration: 120, playbackId: 'play-1' }));
        deliver(event('closed', { playbackId: 'play-1' }));
        deliver(event('timeupdate', { currentTime: 3, duration: 60, playbackId: 'play-2' }));

        expect(seen).toEqual([3]);
    });

    /** A host from before playback ids cannot be told apart, and must keep working. */
    it('still takes an event that carries no playback id', () => {
        const media = factory.create(port);
        const seen: unknown[] = [];
        media.on('play', () => seen.push('play'));

        open(media);
        deliver(event('play'));

        expect(seen).toEqual(['play']);
    });
});
