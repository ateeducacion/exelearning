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
 * is shown changes.
 *
 * The question games use the same API another way: a player with no video, that loads one
 * with each question (`loadVideoById`) and is looked up by the id of its element. Questions can
 * mute the player for a timed interval.
 *
 * A host that can puts the player over the element the iDevice named, which is handed over
 * as it is and followed from there (`child/follow`): the element is given the size YouTube's
 * frame would have had, and nothing is written in it. Any other host shows the video beside
 * the content, and the element says so.
 *
 * It stands in only on a page with one of those games, or whose interactive video is a
 * YouTube one, and then only for that video. A video of the package itself plays in the
 * package as it always did.
 */
import type { MediaController } from '../media/controller';
import type { OpenMediaRequest } from '../media/media-child';
import { getProvider, parseExternalMedia } from '../providers/registry';
import { cssSize, translated } from './facade';
import { inside } from './follow';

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
/** Marks an element that stands for a player, for the one rule that sizes them all. */
const SIZED = 'data-exe-yt';

interface PlayerEvents {
    onReady?(event: { target: unknown }): void;
    onStateChange?(event: { data: number; target: unknown }): void;
    onError?(event: { data: number; target: unknown }): void;
}

interface PlayerConfig {
    videoId?: unknown;
    width?: unknown;
    height?: unknown;
    playerVars?: { controls?: unknown };
    events?: PlayerEvents;
}

export interface LegacyYoutubeWindow {
    document: Document;
    $exe_i18n?: Record<string, string>;
}

export interface LegacyYoutubeOptions {
    win: LegacyYoutubeWindow;
    openMedia(request: OpenMediaRequest): Promise<MediaController | null>;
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

    let ruled = false;

    function Player(target: unknown, config: PlayerConfig = {}) {
        const named = typeof target === 'string' ? doc.getElementById(target) : (target as HTMLElement | null);
        let videoId = String(config.videoId ?? '');
        if (!named || (videoId ? videoId !== interactive : !games)) return INERT;
        const place: HTMLElement = named;

        // YouTube's script puts a frame where the element is, with the size it was asked for
        // as attributes: the size the frame has unless a rule of the page gives it another.
        // Some players have no other, and an element with nothing in it would be nothing high.
        // A rule that weighs nothing says the same of the element.
        if (!ruled) {
            ruled = true;
            const rule = doc.createElement('style');
            rule.textContent = `:where([${SIZED}]){width:var(--exe-yt-w);height:var(--exe-yt-h)}`;
            doc.head.appendChild(rule);
        }
        place.setAttribute(SIZED, '');
        place.style.setProperty('--exe-yt-w', cssSize(String(config.width ?? ''), '640px'));
        place.style.setProperty('--exe-yt-h', cssSize(String(config.height ?? ''), '360px'));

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
        /** A video was asked for in this task, and is asked of the host at the end of it. */
        let queued = false;
        /** Another video was put in the open player, and the host may still be reporting the one before. */
        let stale = false;

        function setMuted(value: boolean): void {
            muted = value;
            media?.setMuted(value);
        }

        function pause(): void {
            held = !started;
            media?.pause();
        }

        /**
         * The learner's way back to a player the host took: a press over the element. Heard
         * on the document, because a game keeps a layer over its video that takes every press
         * and a button under it would be dead.
         */
        const press = (event: MouseEvent) => {
            if (
                place.contains(event.target as Node) ||
                inside(place.getBoundingClientRect(), event.clientX, event.clientY)
            )
                player.playVideo();
        };

        /** What is said where the iDevice expects to see its player. */
        function say(text: string, link = false): void {
            doc.removeEventListener('click', press, true);
            place.replaceChildren();
            if (!text) return;
            const status = doc.createElement('p');
            status.setAttribute('role', 'status');
            status.textContent = text;
            place.appendChild(status);
            if (!link) return;
            const anchor = doc.createElement('a');
            anchor.setAttribute('href', getProvider('youtube')?.buildWatchUrl(videoId) ?? '');
            anchor.setAttribute('target', '_blank');
            anchor.setAttribute('rel', 'noopener noreferrer');
            anchor.textContent = 'YouTube';
            place.appendChild(anchor);
        }

        /** Told as YouTube would tell it, so the iDevice answers in whatever way it has. */
        function fail(code: number, alone: boolean): void {
            media = null;
            // With nobody to offer it, the link is here. A host that refuses offers its own.
            say(translated(win, 'cannotShowHere'), alone);
            events.onError?.({ data: code, target: player });
        }

        function listen(opened: MediaController): void {
            const live = () => media === opened && !stale;
            const state = (data: number) => () => {
                if (live()) events.onStateChange?.({ data, target: player });
            };
            const clock: (payload: unknown) => void = payload => {
                if (!live()) return;
                time = (payload as { currentTime: number }).currentTime;
                if (!end || time < end) return;
                end = 0;
                opened.pause();
                state(ENDED)();
            };
            opened.on('play', () => {
                // The video that was loaded has started: what the host says is about it again.
                if (media === opened) stale = false;
                state(PLAYING)();
                if (media !== opened) return;
                started = true;
                if (muted) opened.setMuted(true);
                if (held) opened.pause();
                held = false;
            });
            opened.on('pause', () => {
                if (live()) held = false;
                state(PAUSED)();
            });
            opened.on('ended', state(ENDED));
            opened.on('timeupdate', clock);
            // The host shows it somewhere else after all, and the element says so.
            opened.on('ready', () => {
                if (media === opened && !opened.inline && !place.firstChild) say(LEGACY_PLAYER_NOTE);
            });
            opened.on('closed', () => {
                if (media !== opened) return;
                // Not this player's doing: the learner closed it, or another video took the
                // one player there is. Paused, as far as the iDevice goes, and the next play
                // opens it again where it was.
                events.onStateChange?.({ data: PAUSED, target: player });
                media = null;
                say('');
                if (!opened.inline) return;
                // In the page the picture has gone from where it was, and the iDevice may have
                // no control of its own to bring it back with.
                const button = doc.createElement('button');
                button.setAttribute('type', 'button');
                button.textContent = translated(win, 'play');
                place.appendChild(button);
                doc.addEventListener('click', press, true);
            });
            opened.on('error', payload => {
                if (media !== opened) return;
                const error = payload as { code?: string; fatal?: boolean };
                const number = Number(error.code || NaN);
                if (error.fatal) fail(NOT_EMBEDDABLE, false);
                // The provider's own refusal, by its number. Anything else that is not the
                // end of it is the host's to deal with: it has a Play button of its own for a
                // click the browser wants, and a player that is slow to answer may yet play.
                else if (Number.isFinite(number)) events.onError?.({ data: number, target: player });
            });
        }

        async function open(): Promise<void> {
            media = null;
            started = held = stale = false;
            const start = Math.floor(time);
            const request = openMedia(
                Object.assign(
                    { provider: 'youtube' as const, videoId, autoplay: true, element: place },
                    start > 0 && { start },
                    config.playerVars?.controls === 0 && { controls: false },
                ),
            ).catch(() => null);
            opening = request;
            const opened = await request;
            if (request !== opening) {
                // Answered for a video that is no longer wanted: it must not go on playing.
                opened?.close();
                return;
            }
            opening = undefined;
            if (!opened) {
                fail(NOT_EMBEDDABLE, true);
                return;
            }
            media = opened;
            say(opened.inline ? '' : LEGACY_PLAYER_NOTE);
            listen(opened);
        }

        /** Ask the host for the video the iDevice ended up asking for. */
        function apply(): void {
            queued = false;
            if (!videoId) {
                // No video: nothing stays open, and nothing is said or offered where it was.
                opening = undefined;
                const was = media;
                media = null;
                was?.close();
                say('');
            } else if (media?.load(videoId, time)) stale = true;
            else void open();
        }

        const player = {
            playVideo() {
                held = false;
                // A video that is about to be asked for plays when it is.
                if (queued) return;
                if (media) media.play();
                else if (videoId && !opening) void open();
            },
            loadVideoById(next: { videoId?: unknown; startSeconds?: unknown; endSeconds?: unknown }) {
                videoId = String(next.videoId ?? '');
                time = Number(next.startSeconds) || 0;
                end = Number(next.endSeconds) || 0;
                started = held = false;
                // At the end of the task, once: two of the games empty the player and load the
                // next video in one breath, which is one thing to ask of the host, and not a
                // player closed and another opened.
                if (!queued) void Promise.resolve().then(apply);
                queued = true;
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
