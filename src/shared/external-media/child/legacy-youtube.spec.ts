import { beforeEach, describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import type { OpenOptions } from '../media/controller';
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

type PlayerConstructor = new (target: string | Element, config: { videoId: string; events?: PlayerEvents }) => Player;

const VIDEO = 'aqz-KE-bpKQ';

let dom: JSDOM;
let win: LegacyYoutubeWindow & { YT?: { Player: PlayerConstructor } };
let requests: OpenOptions[];
let answers: (FakeMedia | null)[];
let heard: string[];

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const place = () => dom.window.document.getElementById('player') as HTMLElement;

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
function player(target: string | Element = 'player', videoId = VIDEO): Player {
    const Constructor = (win.YT as { Player: PlayerConstructor }).Player;
    return new Constructor(target, {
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

        expect(requests).toEqual([{ provider: 'youtube', videoId: VIDEO, autoplay: true }]);
        // Where the script expects to see its player, the learner is told where it is.
        expect(place().textContent).toBe(LEGACY_PLAYER_NOTE);
        expect(place().querySelector('[role="status"]')).not.toBeNull();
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
        expect(requests[1]).toEqual({ provider: 'youtube', videoId: VIDEO, autoplay: true, start: 21 });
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
        media.emit('error', { code: 'not_ready', fatal: false });

        expect(heard).toEqual(['error 101', 'error 150']);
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

    it('opens each video from where the question says, beside the content, as the host only drives it there', async () => {
        const video = game();
        answers = [fakeMedia(), fakeMedia()];
        video.loadVideoById({ videoId: VIDEO, startSeconds: 12.4, endSeconds: 20 });
        await settle();
        expect(requests).toEqual([{ provider: 'youtube', videoId: VIDEO, autoplay: true, start: 12 }]);
        expect(
            requests.every(request => validateMediaCommand({ ...request, type: MEDIA_TYPE, v: 1, action: 'open' })),
        ).toBe(true);
        expect(video.getIframe().textContent).toBe(LEGACY_PLAYER_NOTE);
        video.loadVideoById({ videoId: NEXT, startSeconds: 0.1, endSeconds: 9 });
        await settle();
        expect(requests[1]).toEqual({ provider: 'youtube', videoId: NEXT, autoplay: true });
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
        video.loadVideoById({ videoId: NEXT, startSeconds: 0, endSeconds: 0 });
        await settle();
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
