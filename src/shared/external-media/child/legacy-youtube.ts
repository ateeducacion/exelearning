/**
 * The player an eXeLearning interactive video asks YouTube for, given to it over the host.
 *
 * That iDevice waits for YouTube's IFrame API and then drives a player with four calls:
 * `playVideo`, `pauseVideo`, `seekTo` and `getCurrentTime`, and listens for `onReady`,
 * `onStateChange` and `onError`. It has done exactly that in every release since 3.0. In a
 * sandboxed document the API never arrives, or arrives and builds a player that cannot
 * play, so the video could be started and never watched.
 *
 * This is that much of the API and no more, over the host's player
 * (`media/media-child`). The iDevice's script runs as released: its questions, its timing,
 * its scoring and what it reports to an LMS are its own, untouched. Only where the video
 * is shown changes: beside the content, where the host puts it.
 *
 * The question games use the same API another way: a player with no video, that loads one
 * with each question (`loadVideoById`) and is looked up by the id of its element. Questions can
 * mute the player for a timed interval.
 *
 * It stands in only on a page with one of those games, or whose interactive video is a
 * YouTube one, and then only for that video. A video of the package itself plays in the
 * package as it always did.
 */
import type { MediaController, OpenOptions } from '../media/controller';
import { getProvider, parseExternalMedia } from '../providers/registry';
import { FACADE_TEXT } from './facade';

/** Said where the iDevice expects its player, while the video is open beside the content. */
export const LEGACY_PLAYER_NOTE = 'The video plays beside this page.';

/** The iDevices that load a YouTube video with each question, by the class of their data. */
const GAMES = ['quext', 'vquext', 'selecciona', 'adivina', 'mapa', 'trivial'].map(name => `.${name}-IDevice`).join();

/** YouTube's numbers for a player's state. */
const ENDED = 0;
const PLAYING = 1;
const PAUSED = 2;
/** YouTube's number for a video that will not play in an embedded player. */
const NOT_EMBEDDABLE = 150;

interface PlayerEvents {
    onReady?(event: { target: unknown }): void;
    onStateChange?(event: { data: number; target: unknown }): void;
    onError?(event: { data: number; target: unknown }): void;
}

interface PlayerConfig {
    videoId?: unknown;
    events?: PlayerEvents;
}

export interface LegacyYoutubeWindow {
    document: Document;
    $exe_i18n?: Record<string, string>;
}

export interface LegacyYoutubeOptions {
    win: LegacyYoutubeWindow;
    openMedia(request: OpenOptions): Promise<MediaController | null>;
}

/** A player nobody is behind: what any other request for one gets, as it did before. */
const INERT = { playVideo() {}, pauseVideo() {}, seekTo() {}, getCurrentTime: () => 0 };

/**
 * Stand in for YouTube's API on a page that has a use for it.
 * @returns whether the page's interactive video was given its player.
 */
export function installLegacyYoutube({ win, openMedia }: LegacyYoutubeOptions): boolean {
    const doc = win.document;
    const href = doc.querySelector('.exe-interactive-video #exe-interactive-video-file a[href]')?.getAttribute('href');
    const video = parseExternalMedia(href ?? '');
    const interactive = video?.provider === 'youtube' ? video.resourceId : '';
    const games = !!doc.querySelector(GAMES);
    if (!interactive && !games) return false;

    // Told that the video cannot be shown, the script draws a picture of it whose `onerror`
    // asks for a second one, and again when that fails: for ever, where a policy or a lost
    // connection refuses both. One more try is all it gets.
    const failed = new WeakSet<EventTarget>();
    doc.addEventListener(
        'error',
        event => {
            const picture = event.target as HTMLElement;
            if (!picture.matches?.('.exe-youtube-fallback img')) return;
            if (failed.has(picture)) picture.onerror = null;
            failed.add(picture);
        },
        true,
    );

    function Player(target: unknown, config: PlayerConfig = {}) {
        const place = typeof target === 'string' ? doc.getElementById(target) : (target as HTMLElement | null);
        let videoId = String(config.videoId ?? '');
        if (!place || (videoId ? videoId !== interactive : !games)) return INERT;

        const events = config.events ?? {};
        let media: MediaController | null = null;
        // Only the most recent request can install a player.
        let opening: Promise<MediaController | null> | undefined;
        let time = 0;
        /** Where the part of the video a question uses ends, until it is reached. */
        let end = 0;
        let started = false;
        /** A pause asked for before the video starts, which the host has nothing to apply to yet. */
        let held = false;
        let muted = false;

        function setMuted(value: boolean): void {
            muted = value;
            media?.setMuted(value);
        }

        function pause(): void {
            held = !started;
            media?.pause();
        }

        /** What is said where the iDevice expects to see its player. */
        function say(text: string, link = false): void {
            place?.replaceChildren();
            if (!text) return;
            const status = doc.createElement('p');
            status.setAttribute('role', 'status');
            status.textContent = text;
            place?.appendChild(status);
            if (!link) return;
            const anchor = doc.createElement('a');
            anchor.setAttribute('href', getProvider('youtube')?.buildWatchUrl(videoId) ?? '');
            anchor.setAttribute('target', '_blank');
            anchor.setAttribute('rel', 'noopener noreferrer');
            anchor.textContent = 'YouTube';
            place?.appendChild(anchor);
        }

        /** Told as YouTube would tell it, so the iDevice answers in whatever way it has. */
        function fail(code: number, alone: boolean): void {
            media = null;
            const own = win.$exe_i18n?.cannotShowHere;
            // With nobody to offer it, the link is here. A host that refuses offers its own.
            say(typeof own === 'string' && own ? own : FACADE_TEXT.cannotShowHere, alone);
            events.onError?.({ data: code, target: player });
        }

        function listen(opened: MediaController): void {
            const state = (data: number) => () => {
                if (media === opened) events.onStateChange?.({ data, target: player });
            };
            const clock: (payload: unknown) => void = payload => {
                if (media !== opened) return;
                time = (payload as { currentTime: number }).currentTime;
                if (!end || time < end) return;
                end = 0;
                opened.pause();
                state(ENDED)();
            };
            opened.on('play', () => {
                state(PLAYING)();
                if (media !== opened) return;
                started = true;
                if (muted) opened.setMuted(true);
                if (held) opened.pause();
                held = false;
            });
            opened.on('pause', () => {
                if (media === opened) held = false;
                state(PAUSED)();
            });
            opened.on('ended', state(ENDED));
            opened.on('timeupdate', clock);
            opened.on('closed', () => {
                if (media !== opened) return;
                // The learner closed it: paused, as far as the iDevice goes, and the next
                // play opens it again where it was.
                events.onStateChange?.({ data: PAUSED, target: player });
                media = null;
                say('');
            });
            opened.on('error', payload => {
                if (media !== opened) return;
                const error = payload as { code?: string; fatal?: boolean };
                // The host has a Play button of its own for a click the browser wants.
                if (error.code === 'play_blocked') return;
                const number = Number(error.code);
                if (error.fatal) fail(NOT_EMBEDDABLE, false);
                else events.onError?.({ data: Number.isFinite(number) ? number : NOT_EMBEDDABLE, target: player });
            });
        }

        async function open(): Promise<void> {
            media = null;
            started = held = false;
            const start = Math.floor(time);
            const request = openMedia({
                provider: 'youtube',
                videoId,
                autoplay: true,
                ...(start > 0 ? { start } : {}),
            }).catch(() => null);
            opening = request;
            const opened = await request;
            if (request !== opening) return;
            opening = undefined;
            if (!opened) {
                fail(NOT_EMBEDDABLE, true);
                return;
            }
            media = opened;
            say(LEGACY_PLAYER_NOTE);
            listen(opened);
        }

        const player = {
            playVideo() {
                held = false;
                if (media) media.play();
                else if (videoId && !opening) void open();
            },
            loadVideoById(next: { videoId?: unknown; startSeconds?: unknown; endSeconds?: unknown }) {
                videoId = String(next.videoId ?? '');
                time = Number(next.startSeconds) || 0;
                end = Number(next.endSeconds) || 0;
                void open();
            },
            stopVideo: pause,
            mute: () => setMuted(true),
            unMute: () => setMuted(false),
            getIframe: () => place,
            pauseVideo: pause,
            seekTo(seconds: number) {
                time = seconds;
                media?.seek(seconds);
            },
            getCurrentTime: () => time,
        };

        // After the constructor returns, as the real one does: the iDevice keeps the player
        // in a variable its `onReady` handler may read.
        setTimeout(() => events.onReady?.({ target: player }), 0);
        return player;
    }

    try {
        // Neither assignable nor extensible: where the provider's own script loads after
        // all, it finds an API already there and cannot put a player that will not play in
        // its place.
        Object.defineProperty(win, 'YT', {
            value: Object.freeze({ Player, PlayerState: Object.freeze({ ENDED, PLAYING, PAUSED }) }),
            writable: false,
            configurable: false,
        });
    } catch {
        // The provider's script got there first. Its player is the page's, as before.
        return false;
    }
    return !!interactive;
}
