/**
 * A video provider that does exactly what a test tells it to.
 *
 * The opaque-player lanes replace one thing only: the provider. Every player page the host
 * mounts is answered by one script. Where the host drives the player (YouTube, Vimeo) it
 * speaks that provider's own wire protocol: it acknowledges the handshake, records every
 * command it is sent, and reports the time and state the test dictates. Where the host only
 * shows the player (Dailymotion, Mediateca) it is a page that says where it was loaded from.
 * That is what lets a test put the clock at 4.8 and then at 5.2, refuse a resume, or stay
 * silent, and get the same answer on every run and in every engine.
 */
import { expect, type Frame, type Locator, type Page } from '@playwright/test';

/** What a video area said while its video played somewhere else: the product's own words. */
export { LEGACY_PLAYER_NOTE as BESIDE_NOTE } from '../../../../src/shared/external-media/child/legacy-youtube';

const PROVIDER_HOSTS =
    /(^|\.)(youtube\.com|youtube-nocookie\.com|ytimg\.com|googlevideo\.com|vimeo\.com|vimeocdn\.com|dailymotion\.com|dmcdn\.net|dai\.ly|educa\.madrid\.org)$/;

/** The player pages the host mounts, by the address its registry rebuilds for each provider. */
const PLAYER_PAGES: Record<string, RegExp> = {
    'www.youtube-nocookie.com': /^\/embed\//,
    'player.vimeo.com': /^\/video\//,
    'www.dailymotion.com': /^\/embed\//,
    'geo.dailymotion.com': /^\/player[/.]/,
    'mediateca.educa.madrid.org': /^\/video\//,
};

/**
 * The stand-in for a provider's player page.
 *
 * It answers the handshake, records every command it is sent, and otherwise reports only
 * what the test asks it to, with three exceptions a real player shares: it says it is paused
 * when told to pause, playing when told to play, and playing from the asked second when
 * told to load another video. `stubborn` models a browser that will not start media on a
 * script's say-so: play and load commands are recorded and ignored. Like the real player,
 * it reports an error, and on Vimeo any event, only to a page that asked to hear of it.
 *
 * The test speaks YouTube's terms to every provider (`currentTime`, `duration`, and
 * `playerState` 1 playing, 2 paused, 0 ended); on Vimeo's page they go out as Vimeo's events.
 *
 * @param willing whether a page loaded with `autoplay=1` says by itself that it is playing,
 *     as a browser that lets a video start does
 */
const scriptedPlayer = (willing: boolean) => `<!doctype html><meta charset="utf-8"><title>Scripted player</title>
<body style="margin:0;background:#123;color:#fff;font:16px sans-serif">scripted player
<button id="fullscreen" type="button">Full screen</button>
<script>
(() => {
    const params = new URLSearchParams(location.search);
    const vimeo = location.hostname === 'player.vimeo.com';
    const calls = [];
    const subscribed = new Set();
    let stubborn = false;
    const post = payload => parent.postMessage(JSON.stringify(payload), '*');
    const send = payload => post({ id: 1, channel: 'widget', ...payload });
    const VIMEO_STATES = { 0: 'finish', 1: 'play', 2: 'pause' };
    const tell = (event, data) => { if (subscribed.has(event === 'finish' ? 'ended' : event)) post({ event, data }); };
    const report = info => {
        if (!vimeo) return send({ event: 'infoDelivery', info });
        if (info.currentTime !== undefined || info.duration !== undefined) {
            tell('playProgress', { seconds: info.currentTime, duration: info.duration });
        }
        if (VIMEO_STATES[info.playerState]) tell(VIMEO_STATES[info.playerState]);
    };
    // Once, however many times the page that listens says so.
    let autoplay = () => {
        autoplay = () => {};
        if (${willing} && params.get('autoplay') === '1' && !stubborn) {
            report({ playerState: 1, currentTime: Number(params.get('start')) || 0, duration: 600 });
        }
    };
    const heard = (name, args) => calls.push({ name, args });
    addEventListener('message', event => {
        let data;
        try { data = JSON.parse(event.data); } catch { return; }
        if (vimeo) {
            if (typeof data.method !== 'string') return;
            if (data.method === 'addEventListener') {
                subscribed.add(data.value);
                if (data.value === 'play') autoplay();
                return;
            }
            heard(data.method, data.value === undefined ? [] : [data.value]);
            if (data.method === 'pause') report({ playerState: 2 });
            if (data.method === 'play' && !stubborn) report({ playerState: 1 });
            return;
        }
        if (data.event === 'listening') {
            send({ event: 'onReady' });
            autoplay();
            return;
        }
        if (data.event !== 'command') return;
        const args = Array.isArray(data.args) ? data.args : [];
        if (data.func === 'addEventListener') {
            subscribed.add(args[0]);
            return;
        }
        heard(data.func, args);
        if (data.func === 'pauseVideo') report({ playerState: 2 });
        if (data.func === 'playVideo' && !stubborn) report({ playerState: 1 });
        if (data.func === 'mute' || data.func === 'unMute') player.muted = data.func === 'mute';
        if (data.func === 'loadVideoById') {
            // The host names the video and its first second; YouTube's own script passes one object.
            const next = typeof args[0] === 'object' && args[0] ? args[0] : { videoId: args[0], startSeconds: args[1] };
            player.videoId = String(next.videoId || '');
            if (!stubborn) report({ playerState: 1, currentTime: Number(next.startSeconds) || 0, duration: 600 });
        }
    });
    // The provider's own fullscreen button: it covers the whole screen with this frame.
    document.getElementById('fullscreen').addEventListener('click', () => {
        const root = document.documentElement;
        (root.requestFullscreen || root.webkitRequestFullscreen).call(root);
    });
    const player = window.__player = {
        calls,
        report,
        url: location.href,
        videoId: params.get('video') ||
            location.pathname.split('/').filter(part => part && !['embed', 'video', 'fs'].includes(part)).pop() || '',
        muted: false,
        autoplay: params.get('autoplay'),
        start: params.get('start'),
        controls: params.get('controls'),
        refusePlay(value) { stubborn = value; },
        fail(code) {
            if (vimeo) tell('error');
            else if (subscribed.has('onError')) send({ event: 'onError', info: code });
        },
    };
    // Vimeo's player says it is ready by itself; YouTube's waits to be listened to.
    if (vimeo) post({ event: 'ready' });
})();
</script>`;

/**
 * YouTube's IFrame API, for a page that is NOT sandboxed: the reference a test compares the
 * isolated viewer with. It does what the provider's script does that a page can see: puts a
 * frame where the element was, with the element's own attributes and the asked size, and
 * drives the player in it over the widget protocol, which the scripted player answers. A page
 * that already has an API (the isolated viewer's) is left alone.
 */
const SCRIPTED_YOUTUBE_API = `(() => {
    if (window.YT && window.YT.Player) return;
    const players = new Map();
    addEventListener('message', event => {
        const hear = players.get(event.source);
        if (!hear) return;
        try { hear(JSON.parse(event.data)); } catch {}
    });
    function Player(target, config = {}) {
        const place = typeof target === 'string' ? document.getElementById(target) : target;
        const events = config.events || {};
        const info = { currentTime: 0, duration: 0, playerState: -1, muted: false };
        const frame = document.createElement('iframe');
        // The frame takes the element's place and all it was written with: its id, classes and style.
        for (const { name, value } of place.attributes) frame.setAttribute(name, value);
        frame.setAttribute('width', config.width === undefined ? '640' : config.width);
        frame.setAttribute('height', config.height === undefined ? '360' : config.height);
        frame.setAttribute('frameborder', '0');
        frame.setAttribute('allowfullscreen', '');
        frame.setAttribute('allow', 'autoplay; encrypted-media; fullscreen; picture-in-picture');
        frame.title = 'YouTube video player';
        const vars = new URLSearchParams({ ...config.playerVars, enablejsapi: '1' });
        frame.src = (config.host || 'https://www.youtube.com') + '/embed/' + (config.videoId || '') + '?' + vars;
        const say = message => frame.contentWindow && frame.contentWindow.postMessage(JSON.stringify(message), '*');
        const command = func => (...args) => say({ event: 'command', func, args });
        const player = { getIframe: () => frame, destroy: () => frame.remove() };
        for (const func of ['playVideo', 'pauseVideo', 'stopVideo', 'seekTo', 'mute', 'unMute', 'setVolume',
            'loadVideoById', 'cueVideoById']) player[func] = command(func);
        player.getCurrentTime = () => info.currentTime;
        player.getDuration = () => info.duration;
        player.getPlayerState = () => info.playerState;
        player.isMuted = () => info.muted;
        frame.addEventListener('load', () => {
            players.set(frame.contentWindow, data => {
                if (data.event === 'onReady' && events.onReady) events.onReady({ target: player });
                if (data.event === 'onError' && events.onError) events.onError({ target: player, data: data.info });
                if (data.event !== 'infoDelivery' || !data.info) return;
                const before = info.playerState;
                Object.assign(info, data.info);
                if (data.info.playerState !== undefined && data.info.playerState !== before && events.onStateChange) {
                    events.onStateChange({ target: player, data: info.playerState });
                }
            });
            say({ event: 'listening', id: 1, channel: 'widget' });
            say({ event: 'command', func: 'addEventListener', args: ['onError'] });
        });
        place.replaceWith(frame);
        return player;
    }
    window.YT = { Player, PlayerState: { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 }, loaded: 1 };
    if (typeof window.onYouTubeIframeAPIReady === 'function') window.onYouTubeIframeAPIReady();
})();`;

export interface ProviderHarness {
    /** Every request that left for a provider's domain. */
    providerRequests: string[];
    /** Every provider document that was ever loaded into a frame. */
    playerLoads: string[];
}

export interface ProviderOptions {
    /**
     * A player opened with `autoplay=1` says it is playing as soon as it is listened to, as it
     * does in a browser that lets the video start. Without it the player waits for the test, and
     * a host left waiting for a second and a half offers its own Play control over the video.
     */
    autoplay?: boolean;
    /**
     * Also stand in for what an ordinary, unsandboxed page asks of YouTube: the frame an author
     * wrote (`www.youtube.com/embed/…`) and the IFrame API script an iDevice loads to drive one.
     */
    reference?: boolean;
}

/** Answer the providers with the scripted player, and keep count of what was asked of them. */
export async function installProvider(page: Page, options: ProviderOptions = {}): Promise<ProviderHarness> {
    const harness: ProviderHarness = { providerRequests: [], playerLoads: [] };
    page.on('request', request => {
        if (PROVIDER_HOSTS.test(new URL(request.url()).hostname)) harness.providerRequests.push(request.url());
    });
    const pages: Record<string, RegExp> = options.reference
        ? { ...PLAYER_PAGES, 'www.youtube.com': /^\/embed(\/|$)/ }
        : PLAYER_PAGES;
    const body = scriptedPlayer(!!options.autoplay);
    await page.route(
        url => url.protocol === 'https:' && !!pages[url.hostname]?.test(url.pathname),
        route => {
            harness.playerLoads.push(route.request().url());
            return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
        },
    );
    if (options.reference) {
        await page.route('https://www.youtube.com/iframe_api', route =>
            route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: SCRIPTED_YOUTUBE_API }),
        );
    }
    return harness;
}

/**
 * The one player frame matching `selector`; fails if there is not exactly one.
 *
 * @param root the page holding the frame: the viewer page for a player the host mounted, the
 *     course frame for one an unsandboxed page made itself
 */
export async function scriptedPlayerFrame(root: Page | Frame, selector: string): Promise<Frame> {
    await expect(root.locator(selector)).toHaveCount(1);
    const handle = await root.locator(selector).elementHandle();
    const frame = await handle?.contentFrame();
    if (!frame) throw new Error('the player frame has no document');
    await frame.waitForFunction(() => '__player' in window);
    return frame;
}

/** What the test may say of the player, in YouTube's terms whatever the provider. */
export interface PlayerReport {
    currentTime?: number;
    duration?: number;
    /** 1 playing, 2 paused, 0 ended (and, on YouTube only, 3 buffering, -1 unstarted, 5 cued). */
    playerState?: number;
}

/** One command the player was sent: YouTube's `func` or Vimeo's `method`, with what came with it. */
export interface PlayerCall {
    name: string;
    args: unknown[];
}

interface ScriptedPlayer {
    calls: PlayerCall[];
    report(info: PlayerReport): void;
    url: string;
    videoId: string;
    muted: boolean;
    autoplay: string | null;
    start: string | null;
    controls: string | null;
    refusePlay(value: boolean): void;
    fail(code: number): void;
}

declare global {
    interface Window {
        /** What the scripted player page keeps for the test. */
        __player: ScriptedPlayer;
    }
}

export const report = (frame: Frame, info: PlayerReport) =>
    frame.evaluate(payload => window.__player.report(payload), info);

/** The commands the player was sent with their arguments: a seek's second, the video of a load. */
export const callsOf = (frame: Frame) => frame.evaluate(() => window.__player.calls.slice());

/** The names of the commands the player was sent, in order. */
export const commandsOf = (frame: Frame) => callsOf(frame).then(calls => calls.map(call => call.name));

/** The videos that were loaded into a player after it was mounted: the video and its first second. */
export const loadsOf = (player: Frame) =>
    callsOf(player).then(
        calls => calls.filter(call => call.name === 'loadVideoById').map(call => call.args),
        () => 'the player that was mounted is gone',
    );

/**
 * What the player page was loaded with, and what it has been told since: `url` is the address
 * of the page, `videoId` the video of that address or of the last load command.
 */
export const playerOf = (frame: Frame) =>
    frame.evaluate(() => {
        const { url, videoId, muted, autoplay, start, controls } = window.__player;
        return { url, videoId, muted, autoplay, start, controls };
    });

/** The provider's own error, as its player reports one (150: the owner does not allow embedding). */
export const failWith = (frame: Frame, code: number) => frame.evaluate(value => window.__player.fail(value), code);

export const refusePlay = (frame: Frame, value: boolean) =>
    frame.evaluate(refuse => window.__player.refusePlay(refuse), value);

/**
 * How far apart two elements are on their worst side, in pixels of the page. Infinity while
 * either has no box, so that a poll goes on waiting for it.
 */
export async function apart(a: Locator, b: Locator): Promise<number> {
    const [first, second] = await Promise.all([a.boundingBox(), b.boundingBox()]);
    if (!first || !second) return Infinity;
    return Math.max(...(['x', 'y', 'width', 'height'] as const).map(side => Math.abs(first[side] - second[side])));
}

/** The Interactive Video iDevice shows its Start link before it has its player, which it looks for twice a second. */
export const playerIsBuilt = (course: Frame) =>
    expect
        .poll(() => course.evaluate(() => typeof (window as any).$interactivevideo?.player?.playVideo))
        .toBe('function');

/**
 * Play an Interactive Video up to a slide's second.
 *
 * The iDevice reads the clock twice a second, and shows a slide only when it has first seen
 * a second that is not the slide's.
 *
 * @param slide its place in the iDevice's list of slides, and its second
 */
export async function playTo(course: Frame, player: Frame, slide: { index: number; second: number }): Promise<void> {
    await report(player, { currentTime: slide.second - 1, duration: 60, playerState: 1 });
    await expect
        .poll(() => course.evaluate(index => (window as any).InteractiveVideo.slides[index].current, slide.index))
        .toBe(false);
    await report(player, { currentTime: slide.second + 0.2, duration: 60 });
}
