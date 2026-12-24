import { beforeEach, describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import type { OpenMediaRequest } from '../media/media-child';
import { MEDIA_TYPE } from '../protocol/messages';
import { validateMediaCommand } from '../protocol/schemas';
import { FACADE_TEXT } from './facade';
import { installLegacyYoutube, LEGACY_PLAYER_NOTE, type LegacyYoutubeWindow } from './legacy-youtube';

/**
 * The interactive video of every eXeLearning release before the one that can ask a host
 * waits for YouTube's IFrame API and drives its player with four calls. A sandbox never
 * lets that API in, so the video could be started and never played. Given those four calls
 * over the host's player, that script works as released: its questions, its scoring and
 * what it reports to the LMS are its own, unchanged.
 */
type Listener = (payload: unknown) => void;

interface FakeMedia {
    calls: string[];
    /** Whether the host has the player in the page, where the element is. */
    inline: boolean;
    /** Whether the host can put another video in the player that is open. */
    loads: boolean;
    load(videoId: string, start?: number): boolean;
    close(): void;
    on(event: string, listener: Listener): FakeMedia;
    emit(event: string, payload?: unknown): void;
    play(): void;
    pause(): void;
    seek(seconds: number): void;
    setMuted(muted: boolean): void;
}

function fakeMedia(): FakeMedia {
    const listeners: Record<string, Listener[]> = {};
    const media: FakeMedia = {
        calls: [],
        inline: false,
        loads: false,
        load(videoId, start) {
            if (media.loads) media.calls.push(`load ${videoId} ${start}`);
            return media.loads;
        },
        close: () => media.calls.push('close'),
        on(event, listener) {
            listeners[event] = [...(listeners[event] ?? []), listener];
            return media;
        },
        emit: (event, payload) => (listeners[event] ?? []).forEach(listener => listener(payload)),
        play: () => media.calls.push('play'),
        pause: () => media.calls.push('pause'),
        setMuted: value => media.calls.push(value ? 'mute' : 'unmute'),
        seek: seconds => media.calls.push(`seek ${seconds}`),
    };
    return media;
}

interface Player {
    playVideo(): void;
    pauseVideo(): void;
    seekTo(seconds: number): void;
    getCurrentTime(): number;
}

interface PlayerEvents {
    onReady?(event: { target: Player }): void;
    onStateChange?(event: { data: number }): void;
    onError?(event: { data: number }): void;
}

type PlayerConstructor = new (
    target: string | Element,
    config: { videoId: string; events?: PlayerEvents; [key: string]: unknown },
) => Player;

const VIDEO = 'aqz-KE-bpKQ';

let dom: JSDOM;
let win: LegacyYoutubeWindow & { YT?: { Player: PlayerConstructor } };
let requests: OpenMediaRequest[];
let answers: (FakeMedia | null)[];
let heard: string[];

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const place = () => dom.window.document.getElementById('player') as HTMLElement;
/** What was asked for, without the element it was asked for. */
const asked = () => requests.map(({ element: _element, ...request }) => request);

/** What the released script has put on the page by the time it asks for a player. */
function page(href = `https://www.youtube.com/watch?v=${VIDEO}`): boolean {
    dom = new JSDOM(
        `<body><div class="exe-interactive-video">
            <p id="exe-interactive-video-file" class="js-hidden"><a href="${href}">video</a></p>
            <div id="activity"><div id="player" style="width:448px;height:356px"></div><div id="activity-slide"></div></div>
        </div><div id="other"></div></body>`,
        { url: 'https://lms.example/content.php/token/7/index.html' },
    );
    win = dom.window as unknown as typeof win;
    return installLegacyYoutube({
        win,
        openMedia: request => {
            requests.push(request);
            return Promise.resolve((answers.shift() ?? null) as never);
        },
    });
}

/** Ask for the player as the released script does, recording what it is told. */
function player(target: string | Element = 'player', videoId = VIDEO, config: object = {}): Player {
    const Constructor = (win.YT as { Player: PlayerConstructor }).Player;
    return new Constructor(target, {
        ...config,
        videoId,
        events: {
            onReady: () => heard.push('ready'),
            onStateChange: event => heard.push(`state ${event.data}`),
            onError: event => heard.push(`error ${event.data}`),
        },
    });
}

beforeEach(() => {
    requests = [];
    answers = [fakeMedia()];
    heard = [];
});

describe('where it stands in', () => {
    it('is there for a page whose interactive video is a YouTube one', () => {
        expect(page()).toBe(true);
        expect(typeof win.YT?.Player).toBe('function');
    });

    it('is not there for a video of the package, of another provider, or with no interactive video at all', () => {
        for (const href of ['resources/clip.mp4', 'https://mediateca.educa.madrid.org/video/ywxnnec399bb1seu']) {
            expect(page(href)).toBe(false);
            expect(win.YT).toBeUndefined();
        }
        dom = new JSDOM('<body><p>Nothing of the kind.</p></body>', { url: 'https://lms.example/x/index.html' });
        expect(installLegacyYoutube({ win: dom.window as never, openMedia: () => Promise.resolve(null) })).toBe(false);
    });

    /** Where a site lets the provider's script load after all, it must not take this one's place. */
    it('cannot be replaced by the script it stands in for', () => {
        page();
        const own = win.YT;
        try {
            (win as { YT?: unknown }).YT = { loading: 0 };
            (win.YT as { Player?: unknown }).Player = () => undefined;
        } catch {
            // A strict-mode script is refused out loud; a sloppy one silently. Either will do.
        }

        expect(win.YT).toBe(own);
        expect(win.YT?.Player).toBe(own?.Player);
    });

    it('answers only for that video: any other request for a player gets one that never answers', async () => {
        page();
        const other = player(dom.window.document.getElementById('other') as Element, 'dQw4w9WgXcQ');
        other.playVideo();
        other.pauseVideo();
        other.seekTo(3);
        await settle();

        expect(heard).toEqual([]);
        expect(requests).toEqual([]);
        expect(other.getCurrentTime()).toBe(0);
    });
});

describe('the player the script is given', () => {
    it('is ready at once, having asked nobody for anything', async () => {
        page();
        player();
        expect(heard).toEqual([]);
        await settle();

        expect(heard).toEqual(['ready']);
        expect(requests).toEqual([]);
        expect(place().textContent).toBe('');
    });

    it('opens the video beside the content when the script plays it, to be driven', async () => {
        page();
        player().playVideo();
        await settle();

        expect(asked()).toEqual([{ provider: 'youtube', videoId: VIDEO, autoplay: true }]);
        // Where the script expects to see its player, the learner is told where it is.
        expect(place().textContent).toBe(LEGACY_PLAYER_NOTE);
        expect(place().querySelector('[role="status"]')).not.toBeNull();
    });

    /** Where it is on the page is measured by whoever talks to the host, when it knows the host. */
    it('hands over the element the script expects its player in', async () => {
        page();
        player().playVideo();
        await settle();

        expect(requests[0].element).toBe(place());
    });

    it('asks for the picture alone when the script asked YouTube for a player with no controls', async () => {
        for (const [controls, expected] of [
            [0, false],
            [1, undefined],
            [undefined, undefined],
        ]) {
            requests = [];
            answers = [fakeMedia()];
            page();
            player('player', VIDEO, { playerVars: { controls } }).playVideo();
            await settle();

            expect((requests[0] as { controls?: boolean }).controls).toBe(expected as never);
            expect('controls' in requests[0]).toBe(expected === false);
        }
    });

    it('writes nothing where the host has put the player itself', async () => {
        page();
        const media = answers[0] as FakeMedia;
        media.inline = true;
        place().textContent = 'What an earlier refusal left there.';
        player().playVideo();
        await settle();
        media.emit('ready');

        expect(place().childNodes).toHaveLength(0);
    });

    /** No room for it, or no frame to put it over: it is shown as any other, and that is said. */
    it('says where the video is once the host says it is not in the page after all', async () => {
        page();
        const media = answers[0] as FakeMedia;
        media.inline = true;
        player().playVideo();
        await settle();
        expect(place().textContent).toBe('');

        media.inline = false;
        media.emit('ready');
        expect(place().textContent).toBe(LEGACY_PLAYER_NOTE);
    });

    it('reports the state and the time the host reports, which the script finds its questions by', async () => {
        page();
        const media = answers[0] as FakeMedia;
        const video = player();
        video.playVideo();
        await settle();
        heard = [];

        media.emit('play');
        media.emit('timeupdate', { currentTime: 12.5, duration: 60 });
        expect(video.getCurrentTime()).toBe(12.5);
        media.emit('pause');
        media.emit('timeupdate', { currentTime: 40, duration: 60 });
        expect(video.getCurrentTime()).toBe(40);
        media.emit('ended');

        expect(heard).toEqual(['state 1', 'state 2', 'state 0']);
    });

    it('passes pause, seek and resume on to the one player it opened', async () => {
        page();
        const media = answers[0] as FakeMedia;
        const video = player();
        video.playVideo();
        await settle();

        video.pauseVideo();
        video.seekTo(30);
        video.playVideo();

        expect(media.calls).toEqual(['pause', 'seek 30', 'play']);
        expect(video.getCurrentTime()).toBe(30);
        expect(requests).toHaveLength(1);
    });

    /** The script plays again after every question; a second press must not open a second player. */
    it('asks once, however often the script plays before the host has answered', async () => {
        page();
        const video = player();
        video.playVideo();
        video.playVideo();
        await settle();

        expect(requests).toHaveLength(1);
    });

    it('does not lose a pause asked for before the video starts', async () => {
        for (const wait of [false, true]) {
            const media = fakeMedia();
            answers = [media];
            page();
            const video = player();
            video.playVideo();
            if (wait) await settle();
            video.pauseVideo();
            await settle();
            media.emit('play');
            expect(media.calls.at(-1)).toBe('pause');
            media.emit('pause');
            // The learner plays it from the host.
            const { length } = media.calls;
            media.emit('play');
            expect(media.calls).toHaveLength(length);
        }
    });

    it('opens it again where it was, once the learner has closed the player', async () => {
        page();
        const first = answers[0] as FakeMedia;
        answers.push(fakeMedia());
        const video = player();
        video.playVideo();
        await settle();
        first.emit('timeupdate', { currentTime: 21.7, duration: 60 });
        heard = [];

        first.emit('closed');
        expect(heard).toEqual(['state 2']);
        expect(place().textContent).toBe('');

        video.playVideo();
        await settle();
        expect(asked()[1]).toEqual({ provider: 'youtube', videoId: VIDEO, autoplay: true, start: 21 });
    });
});

/**
 * YouTube's own script puts a frame where the element was, with the width and height it was
 * asked for as attributes: the size the frame has unless a rule of the page says another.
 * Some players have no other size, and would be nothing high.
 */
describe('the size of the element', () => {
    const sized = (config: object) => {
        player('player', VIDEO, config);
        return ['--exe-yt-w', '--exe-yt-h'].map(name => place().style.getPropertyValue(name));
    };

    it('is the one the script asked YouTube for', () => {
        page();
        expect(sized({ width: '100%', height: '100%' })).toEqual(['100%', '100%']);
        expect(sized({ width: '448', height: 356 })).toEqual(['448px', '356px']);
        expect(sized({})).toEqual(['640px', '360px']);
    });

    it('is given by one rule, that any rule of the page beats', () => {
        page();
        sized({});
        sized({});
        const rules = Array.from(dom.window.document.querySelectorAll('style'), rule => rule.textContent);

        expect(rules).toEqual([':where([data-exe-yt]){width:var(--exe-yt-w);height:var(--exe-yt-h)}']);
        expect(place().matches('[data-exe-yt]')).toBe(true);
        // What the page says of the element itself is not touched.
        expect(place().style.width).toBe('448px');
    });

    it('is left alone for a player that is not this one’s to give', () => {
        page();
        const other = dom.window.document.getElementById('other') as HTMLElement;
        player(other, 'dQw4w9WgXcQ', { width: 300, height: 200 });

        expect(other.hasAttribute('data-exe-yt')).toBe(false);
        expect(dom.window.document.querySelector('style')).toBeNull();
    });
});

/**
 * There is one player, and another video can take it. In the page, the picture is gone from
 * where it was: the learner gets a way back to it there, under whatever the activity has
 * over its video.
 */
describe('a player the host took away', () => {
    async function taken(): Promise<{ video: Player; first: FakeMedia; second: FakeMedia }> {
        page();
        const first = answers[0] as FakeMedia;
        const second = fakeMedia();
        first.inline = second.inline = true;
        answers.push(second);
        const video = player();
        video.playVideo();
        await settle();
        first.emit('play');
        first.emit('timeupdate', { currentTime: 21.7, duration: 60 });
        heard = [];
        first.emit('closed');
        return { video, first, second };
    }
    const hint = () => place().querySelector('button') as HTMLButtonElement;
    const press = (target: Element, at: { clientX: number; clientY: number }) =>
        target.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, ...at }));
    /** The element is at 100,50 and 448 by 356. A DOM library lays nothing out. */
    const laidOut = () => {
        place().getBoundingClientRect = () =>
            ({ left: 100, top: 50, right: 548, bottom: 406, width: 448, height: 356 }) as DOMRect;
    };

    it('is reported as paused, where it was, with a way to play it again in its place', async () => {
        const { video } = await taken();

        expect(heard).toEqual(['state 2']);
        expect(video.getCurrentTime()).toBe(21.7);
        expect(hint().type).toBe('button');
        expect(hint().textContent).toBe(FACADE_TEXT.play);
        expect(requests).toHaveLength(1);
    });

    it('says it in the language of the content', async () => {
        page();
        win.$exe_i18n = { play: 'Reproducir' };
        const media = answers[0] as FakeMedia;
        media.inline = true;
        player().playVideo();
        await settle();
        media.emit('closed');

        expect(hint().textContent).toBe('Reproducir');
    });

    /** A game has a layer over its video that takes every press: a button under it is dead. */
    it('is opened again where it was by a press anywhere over the element, whatever takes it', async () => {
        await taken();
        laidOut();
        const other = dom.window.document.getElementById('other') as Element;

        press(other, { clientX: 99, clientY: 60 });
        press(other, { clientX: 300, clientY: 407 });
        await settle();
        expect(requests).toHaveLength(1);

        press(other, { clientX: 300, clientY: 200 });
        await settle();
        expect(asked()[1]).toEqual({ provider: 'youtube', videoId: VIDEO, autoplay: true, start: 21 });
        expect(place().querySelector('button')).toBeNull();

        // Once: the press that brought it back is not listened for any more.
        press(other, { clientX: 300, clientY: 200 });
        await settle();
        expect(requests).toHaveLength(2);
    });

    it('is opened again by its button, pressed from the keyboard', async () => {
        await taken();
        laidOut();
        press(hint(), { clientX: 0, clientY: 0 });
        await settle();

        expect(requests).toHaveLength(2);
    });

    it('is opened again by the script, which then has no use for the button', async () => {
        const { video } = await taken();
        laidOut();
        video.playVideo();
        await settle();
        expect(requests).toHaveLength(2);
        expect(place().querySelector('button')).toBeNull();

        press(place(), { clientX: 300, clientY: 200 });
        await settle();
        expect(requests).toHaveLength(2);
    });

    /** Beside the content the learner closed it, and finds the activity's own way back to it. */
    it('leaves no button for a player that was not in the page', async () => {
        page();
        const media = answers[0] as FakeMedia;
        player().playVideo();
        await settle();
        media.emit('closed');
        laidOut();
        press(place(), { clientX: 300, clientY: 200 });
        await settle();

        expect(place().childNodes).toHaveLength(0);
        expect(requests).toHaveLength(1);
    });
});

describe('when the video cannot be played here', () => {
    it('tells the script as YouTube would, and the learner where to find it, when nobody answers', async () => {
        page();
        answers = [null];
        const video = player();
        await settle();
        video.playVideo();
        await settle();

        expect(heard).toEqual(['ready', 'error 150']);
        expect(place().textContent).toContain(FACADE_TEXT.cannotShowHere);
        const link = place().querySelector('a') as HTMLAnchorElement;
        expect(link.href).toBe(`https://www.youtube.com/watch?v=${VIDEO}`);
        expect(link.target).toBe('_blank');
        expect(link.rel).toBe('noopener noreferrer');
    });

    /** The host says so on its own page, with a link that opens a tab that works. */
    it('tells the script, and leaves the link to the host, when the host refuses', async () => {
        page();
        const media = answers[0] as FakeMedia;
        player().playVideo();
        await settle();
        heard = [];

        media.emit('error', { code: 'blocked', fatal: true });

        expect(heard).toEqual(['error 150']);
        expect(place().textContent).toBe(FACADE_TEXT.cannotShowHere);
        expect(place().querySelector('a')).toBeNull();
    });

    /**
     * Told that the video cannot be shown, the script draws a picture of it whose `onerror`
     * asks for another one, and asks again when that fails too. Where a policy refuses both,
     * that never ends: the page stops answering and its memory fills.
     */
    it('lets the script try its second picture of the video once, not for ever', () => {
        page();
        place().innerHTML = '<div class="exe-youtube-fallback"><img alt=""></div><img alt="" id="own">';
        const tries = { fallback: 0, own: 0 };
        const fallback = place().querySelector('.exe-youtube-fallback img') as HTMLImageElement;
        const own = place().querySelector('#own') as HTMLImageElement;
        fallback.onerror = () => void tries.fallback++;
        own.onerror = () => void tries.own++;

        for (let i = 0; i < 5; i++) {
            for (const picture of [fallback, own]) picture.dispatchEvent(new dom.window.Event('error'));
        }

        expect(tries).toEqual({ fallback: 1, own: 5 });
    });

    it('passes on the provider’s own refusal by its number, and stays quiet about a click the browser wants', async () => {
        page();
        const media = answers[0] as FakeMedia;
        player().playVideo();
        await settle();
        heard = [];

        media.emit('error', { code: 'play_blocked', fatal: false });
        media.emit('error', { code: '101', fatal: false });

        expect(heard).toEqual(['error 101']);
    });

    /** A player that has not answered yet may still play: YouTube's 150 would end the activity. */
    it('does not tell the script that the video cannot be embedded when the player is only slow', async () => {
        page();
        const media = answers[0] as FakeMedia;
        player().playVideo();
        await settle();
        heard = [];

        media.emit('error', { code: 'no_response', fatal: false });
        media.emit('error', { code: 'not_ready', fatal: false });

        expect(heard).toEqual([]);
        expect(place().textContent).toBe(LEGACY_PLAYER_NOTE);
    });
});

/** The games ask for a player with no video, and load one with each question. */
describe('the player a game is given', () => {
    const NEXT = 'dQw4w9WgXcQ';
    type GamePlayer = Player & {
        loadVideoById(video: unknown): void;
        getIframe(): Element;
        mute(): void;
        unMute(): void;
        stopVideo(): void;
    };

    const element = () => dom.window.document.getElementById('quextVideo-0') as HTMLElement;

    function game(): GamePlayer {
        dom = new JSDOM('<body><div class="quext-IDevice"><div id="quextVideo-0"></div></div></body>', {
            url: 'https://lms.example/content.php/token/7/index.html',
        });
        win = dom.window as unknown as typeof win;
        const driven = installLegacyYoutube({
            win,
            openMedia: request => {
                requests.push(request);
                return Promise.resolve((answers.shift() ?? null) as never);
            },
        });
        // What is true only of an interactive video, whose start link is then left alone.
        expect(driven).toBe(false);
        return player('quextVideo-0', '') as GamePlayer;
    }

    it('is ready under the name the game looks its instance up by, and asks for nothing yet', async () => {
        const video = game();
        await settle();
        expect(heard).toEqual(['ready']);
        expect(video.getIframe().id).toBe('quextVideo-0');
        expect(requests).toEqual([]);
        video.playVideo();
        await settle();
        expect(requests).toEqual([]);
    });

    it('opens each video from where the question says, again for each where the host cannot change it', async () => {
        const video = game();
        answers = [fakeMedia(), fakeMedia()];
        video.loadVideoById({ videoId: VIDEO, startSeconds: 12.4, endSeconds: 20 });
        await settle();
        expect(asked()).toEqual([{ provider: 'youtube', videoId: VIDEO, autoplay: true, start: 12 }]);
        expect(requests[0].element).toBe(element());
        expect(
            asked().every(request => validateMediaCommand({ ...request, type: MEDIA_TYPE, v: 1, action: 'open' })),
        ).toBe(true);
        expect(video.getIframe().textContent).toBe(LEGACY_PLAYER_NOTE);
        video.loadVideoById({ videoId: NEXT, startSeconds: 0.1, endSeconds: 9 });
        await settle();
        expect(asked()[1]).toEqual({ provider: 'youtube', videoId: NEXT, autoplay: true });
    });

    /** One frame of the provider's, and one press of the learner's, then serve the whole game. */
    it('puts each next video in the player that is open, where the host can', async () => {
        const video = game();
        const media = answers[0] as FakeMedia;
        media.inline = media.loads = true;
        video.loadVideoById({ videoId: VIDEO, startSeconds: 12.4, endSeconds: 55 });
        await settle();
        media.emit('play');
        media.emit('timeupdate', { currentTime: 50, duration: 60 });
        heard = [];

        video.loadVideoById({ videoId: NEXT, startSeconds: 5, endSeconds: 9 });
        await settle();
        expect(media.calls).toEqual(['load dQw4w9WgXcQ 5']);
        expect(requests).toHaveLength(1);
        expect(video.getCurrentTime()).toBe(5);

        // What the host still had to say of the video that was there is not about this one:
        // its clock is past the end of this question's part, and would end it at once.
        media.emit('timeupdate', { currentTime: 50.2, duration: 60 });
        media.emit('pause');
        media.emit('ended');
        expect(video.getCurrentTime()).toBe(5);
        expect(heard).toEqual([]);
        expect(media.calls).toEqual(['load dQw4w9WgXcQ 5']);

        media.emit('play');
        media.emit('timeupdate', { currentTime: 9.1, duration: 30 });
        expect(heard).toEqual(['state 1', 'state 0']);
        expect(media.calls).toEqual(['load dQw4w9WgXcQ 5', 'pause']);
    });

    /** Two of the games empty the player, pause it and load the next video, all at once. */
    it('takes what a game asks for at once as the one thing it ends up asking for', async () => {
        const video = game();
        const media = answers[0] as FakeMedia;
        media.inline = media.loads = true;
        video.loadVideoById({ videoId: VIDEO, startSeconds: 0, endSeconds: 0 });
        await settle();
        media.emit('play');

        video.loadVideoById({ videoId: '' });
        video.pauseVideo();
        video.loadVideoById({ videoId: NEXT, startSeconds: 3, endSeconds: 0 });
        video.playVideo();
        await settle();
        expect(media.calls).toEqual(['pause', 'load dQw4w9WgXcQ 3']);
        expect(requests).toHaveLength(1);

        // The pause was for the video that went, not for this one.
        media.emit('play');
        expect(media.calls).toHaveLength(2);
    });

    it('opens once for what a game asks for at once with no player open', async () => {
        const video = game();
        video.loadVideoById({ videoId: '' });
        video.loadVideoById({ videoId: NEXT, startSeconds: 3, endSeconds: 0 });
        video.playVideo();
        await settle();

        expect(asked()).toEqual([{ provider: 'youtube', videoId: NEXT, autoplay: true, start: 3 }]);
    });

    /** A question with no video: the games say so with a video that has no id. */
    describe('told to load no video', () => {
        it('closes the player that is open, and leaves nothing where it was', async () => {
            const video = game();
            const media = answers[0] as FakeMedia;
            media.inline = true;
            video.loadVideoById({ videoId: VIDEO, startSeconds: 12, endSeconds: 20 });
            await settle();
            media.emit('play');
            heard = [];

            video.loadVideoById({ videoId: '' });
            await settle();
            expect(media.calls).toEqual(['close']);
            // The host says it closed: that was asked for, and is nobody's to be told.
            media.emit('closed');
            video.playVideo();
            await settle();

            expect(heard).toEqual([]);
            expect(element().childNodes).toHaveLength(0);
            expect(requests).toHaveLength(1);
        });

        it('takes away what was said where the player was expected', async () => {
            const video = game();
            video.loadVideoById({ videoId: VIDEO });
            await settle();
            expect(element().textContent).toBe(LEGACY_PLAYER_NOTE);

            video.loadVideoById({ videoId: '' });
            await settle();
            expect(element().childNodes).toHaveLength(0);
        });

        it('closes a player the host had not answered for yet, when it does', async () => {
            const video = game();
            const media = answers[0] as FakeMedia;
            video.loadVideoById({ videoId: VIDEO });
            await Promise.resolve();
            expect(requests).toHaveLength(1);
            video.loadVideoById({ videoId: '' });
            await settle();
            media.emit('play');

            expect(media.calls).toEqual(['close']);
            expect(heard).toEqual(['ready']);
            expect(element().childNodes).toHaveLength(0);
        });

        it('takes away the way back to a player the host took', async () => {
            const video = game();
            const media = answers[0] as FakeMedia;
            media.inline = true;
            video.loadVideoById({ videoId: VIDEO });
            await settle();
            media.emit('closed');
            expect(element().querySelector('button')).not.toBeNull();

            video.loadVideoById({ videoId: '' });
            await settle();
            element().getBoundingClientRect = () =>
                ({ left: 0, top: 0, right: 400, bottom: 300, width: 400, height: 300 }) as DOMRect;
            element().dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, clientX: 9, clientY: 9 }));
            await settle();

            expect(element().childNodes).toHaveLength(0);
            expect(requests).toHaveLength(1);
        });

        it('does nothing at all when nothing was open', async () => {
            const video = game();
            video.loadVideoById({ videoId: '' });
            await settle();

            expect(requests).toEqual([]);
            expect(element().childNodes).toHaveLength(0);
            expect(heard).toEqual(['ready']);
        });
    });

    it('stops at the end of the question’s part, once', async () => {
        const video = game();
        const media = answers[0] as FakeMedia;
        video.loadVideoById({ videoId: VIDEO, startSeconds: 5, endSeconds: 20 });
        await settle();
        heard = [];
        media.emit('timeupdate', { currentTime: 19.9, duration: 60 });
        expect(media.calls).toEqual([]);
        media.emit('timeupdate', { currentTime: 20.1, duration: 60 });
        media.emit('timeupdate', { currentTime: 20.3, duration: 60 });
        expect(media.calls).toEqual(['pause']);
        expect(heard).toEqual(['state 0']);
        expect(video.getCurrentTime()).toBe(20.3);
    });

    it('listens only to the last video asked for, however late the first one is answered', async () => {
        const video = game();
        const [first, second] = [answers[0] as FakeMedia, fakeMedia()];
        answers.push(second);
        video.loadVideoById({ videoId: VIDEO, startSeconds: 0, endSeconds: 0 });
        // The next question, before the host has answered for this one.
        await Promise.resolve();
        video.loadVideoById({ videoId: NEXT, startSeconds: 0, endSeconds: 0 });
        await settle();
        expect(requests).toHaveLength(2);
        first.emit('timeupdate', { currentTime: 50, duration: 60 });
        expect(video.getCurrentTime()).toBe(0);
        second.emit('timeupdate', { currentTime: 3, duration: 60 });
        expect(video.getCurrentTime()).toBe(3);
        video.stopVideo();
        expect(second.calls).toEqual(['pause']);
        video.mute();
        video.unMute();
        expect(second.calls).toEqual(['pause', 'mute', 'unmute']);
    });

    it('applies a timed mute requested before the question starts playing', async () => {
        const video = game();
        const opened = answers[0] as FakeMedia;
        video.loadVideoById({ videoId: VIDEO });
        video.mute();
        await settle();
        opened.emit('play');
        video.unMute();
        expect(opened.calls).toEqual(['mute', 'unmute']);
    });
});
