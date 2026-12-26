/**
 * The host assembled: session → command dispatch → panel + player → events back.
 *
 * Every part it composes decides its own thing and is tested on its own. What lives here
 * is the lifecycle, and the rule that shapes it: **one player at a time per content frame**.
 * A second `open`, or the content re-announcing itself, discards the previous player and
 * panel rather than stacking another on top — otherwise two videos sound at once and only
 * one of them is reachable.
 *
 * Where it is shown is the content's to ask and the page's to give: in the place the
 * content has for it, inside the content frame's own rectangle, when the frame was attached
 * for that; otherwise in a panel beside the content. The content is told which it got.
 *
 * What an `open` may show is decided here and nowhere else (`host/url-policy.ts`): the
 * content asks, by provider and id or by URL, and is told `blocked` when the answer is no.
 * It is also told so that it can keep the link it already has, which works without us.
 *
 * Time updates are event-driven, not polled: the providers volunteer the time in their
 * event stream, and each of those events is forwarded as a `timeupdate`.
 */
import { type EmbedPolicy, mayShowProvider, resolveEmbedUrl } from '../host/url-policy';
import { type DownloadButton, offerLinkPort } from '../links';
import {
    type InlineOpen,
    MEDIA_TYPE,
    type MediaPlacement,
    type MediaSlot,
    PROTOCOL_VERSION,
} from '../protocol/messages';
import { getProvider, parseExternalMedia } from '../providers/registry';
import type { ProviderDefinition } from '../providers/types';
import { createMediaPanel, type MediaPanelOptions } from './panel';
import { mountFrame, mountPlayer, type PlayerAdapter } from './player-adapter';
import { getDialect } from './provider-dialects';
import { createMediaSessionHost, type MediaChannel, type MediaSession } from './session';

export interface MediaHostOptions {
    /** The content document's window: the only sender a `hello` is accepted from. */
    contentWindow: { postMessage(message: unknown, targetOrigin: string, transfer?: unknown[]): void };
    doc: MediaPanelOptions['doc'] & { createElement(tag: string): never };
    win: {
        addEventListener(type: string, listener: (event: unknown) => void): void;
        removeEventListener(type: string, listener: (event: unknown) => void): void;
    };
    /** This page's origin, which is what lets a player accept commands at all. */
    origin: string;
    translate(key: string): string;
    createChannel(): MediaChannel;
    /** What this host shows. Absent: every registry provider, and any unrelated https embed. */
    policy?: EmbedPolicy;
    /**
     * A container of the host's own, beside the content frame, that the panel is mounted
     * in. Without one the panel floats in a corner of the page (see `panel.ts`).
     */
    panel?: MediaPanelOptions['mount'];
    inlineFrame?: HTMLIFrameElement;
    download?: DownloadButton;
    /** Replaces the panel altogether. For tests; a host has no reason to. */
    createSurface?(options: MediaSurfaceOptions): MediaSurface;
    /**
     * The content frame's element. Its `load` event is how a document that leaves without
     * closing its video is noticed; and it is where focus goes back to when the learner
     * closes the panel.
     */
    frame?: {
        addEventListener(type: string, listener: () => void): void;
        removeEventListener(type: string, listener: () => void): void;
        focus?(): void;
    };
    /** Injected so the resume watchdog is deterministic under test. */
    setTimeout?(handler: () => void, ms: number): unknown;
    clearTimeout?(handle: unknown): void;
    /** How long a requested play may stay unanswered before the learner is offered a button. */
    playGraceMs?: number;
    /** How long a player may say nothing at all before the content is told it did not answer. */
    readyGraceMs?: number;
}

export interface MediaSurfaceOptions {
    doc: MediaHostOptions['doc'];
    translate(key: string): string;
    /** The same thing on a page of its own, for the surface to link to. */
    link?: string | null;
    slot?: MediaSlot;
    /** In the content's own place and unseen, until a `place` says where that is. */
    hidden?: boolean;
    /** Said in place of a player. */
    message?: string;
    /** Called once, when the learner dismisses the surface. */
    onClose(): void;
}

/** What the host needs from wherever the player is shown. */
export interface MediaSurface {
    body(): unknown;
    /** True when the player is in the place the content asked for, and not in a panel beside it. */
    readonly inline?: boolean;
    place?(placement: MediaPlacement): void;
    showFallback?(visible: boolean): void;
    /** The page its link leads to, when the player is given another video. */
    relink?(href: string): void;
    close(): void;
    /** Move focus to the surface. Optional. */
    focus?(): void;
    /** Offer the learner a control of the host's own to start playback. Optional. */
    offerPlay?(resume: () => void): void;
    withdrawPlay?(): void;
}

/**
 * A browser may refuse to start media that only a script asked for. Long enough for a
 * player that is buffering to report `play`, short enough that the learner is not left
 * looking at a paused video wondering whose turn it is.
 */
export const DEFAULT_PLAY_GRACE_MS = 1500;

/**
 * A player that loads says so; one that cannot (no network, the provider blocked here, an
 * error page in the frame) says nothing, and a frame's `load` fires either way. Long
 * enough for a slow connection; and being wrong is cheap, because a player that answers
 * late is taken at its word.
 */
export const DEFAULT_READY_GRACE_MS = 15000;

export interface AttachedMediaHost {
    /** Stop playback and notify the activity without discarding its port. */
    close(): void;
    detach(): void;
}

function hostnameOf(origin: string): string {
    try {
        return new URL(origin).hostname;
    } catch {
        return '';
    }
}

/** Already through the protocol schema: one of `{provider, videoId}` or `{url}`, never both. */
interface OpenCommand extends InlineOpen {
    provider?: string;
    videoId?: string;
    url?: string;
    start?: number;
    autoplay?: boolean;
    passive?: boolean;
    playbackId?: string;
}

/** One opened video: its surface, its player, and the id its events are stamped with. */
interface Playback {
    id: string | undefined;
    surface: MediaSurface;
    player: PlayerAdapter | null;
    /** Whose ids the player takes. Null for an address the content named. */
    provider: ProviderDefinition | null;
    /** Nobody drives it: an embed the learner started. */
    passive: boolean;
    /** The learner who asked for it has still to be taken to it: it opened unseen. */
    unvisited: boolean;
    playing: boolean;
    /** It was given another video, and has not yet said that one is playing. */
    loading: boolean;
    /** The player has said it is ready. A command sent to it before that is lost. */
    ready: boolean;
    /** The video it was asked to load before then, loaded when it is ready. */
    next?: [videoId: string, start?: number | null];
    watchdog: unknown;
    /** Runs until the player says anything at all. */
    silence: unknown;
}

export function attachMediaHost(options: MediaHostOptions): AttachedMediaHost {
    const { contentWindow, doc, win, origin, translate, createChannel, frame, policy } = options;
    const startTimer = options.setTimeout ?? ((handler, ms) => setTimeout(handler, ms));
    // One task later: Firefox ignores a request to focus a frame that is made while it is
    // still dispatching the key or the click that closed the panel.
    let focusTimer: unknown = null;
    const returnFocus = {
        focus() {
            cancelFocus();
            focusTimer = startTimer(() => {
                focusTimer = null;
                frame?.focus?.();
            }, 0);
        },
    };

    /**
     * Move focus to a player the learner asked for. Not while it is unseen, which is how
     * content opens an embed that it places in its next message: what is unseen takes no
     * focus, so it is given when the player shows.
     */
    function visit(playback: Playback, hidden: unknown): void {
        playback.unvisited = !!hidden;
        if (!hidden) playback.surface.focus?.();
    }

    function cancelFocus(): void {
        if (focusTimer !== null) stopTimer(focusTimer);
        focusTimer = null;
    }
    const createSurface =
        options.createSurface ??
        (surface =>
            createMediaPanel({
                ...surface,
                mount: options.panel,
                inlineFrame: options.inlineFrame,
                returnFocus,
            }) as MediaSurface);
    const location = { origin, hostname: hostnameOf(origin) };
    const stopTimer = options.clearTimeout ?? (handle => clearTimeout(handle as never));
    const playGraceMs = options.playGraceMs ?? DEFAULT_PLAY_GRACE_MS;
    const readyGraceMs = options.readyGraceMs ?? DEFAULT_READY_GRACE_MS;

    let active: Playback | null = null;
    /** A panel that says what is not shown, and where else it is. Never a playback. */
    let notice: MediaSurface | null = null;
    let detached = false;
    let links = offerLinkPort(options.inlineFrame, options.download);

    const session = createMediaSessionHost({
        contentWindow,
        createChannel,
        inline: Boolean(options.inlineFrame),
        onCommand: dispatch,
        // A new document in this window gets a fresh port; whatever the previous one was
        // watching must not outlive it.
        onTeardown: () => discardPlayback(),
    });

    function send(current: MediaSession, event: Record<string, unknown>): void {
        current.port.postMessage({ type: MEDIA_TYPE, v: PROTOCOL_VERSION, ...event });
    }

    function stopWatching(playback: Playback): void {
        if (playback.watchdog !== null) stopTimer(playback.watchdog);
        playback.watchdog = null;
        playback.surface.withdrawPlay?.();
    }

    /** The player answered, or is gone: either way nobody is waiting to hear from it. */
    function heard(playback: Playback): void {
        if (playback.silence !== null) stopTimer(playback.silence);
        playback.silence = null;
    }

    /**
     * Remove the current player and surface, if any. Silent: reports nothing.
     *
     * `active` is cleared BEFORE the surface closes, and that order is the whole of the
     * silence: closing runs the surface's own `onClose`, which reports only for the
     * playback that is still current. Closing first told the content that the video it
     * had just opened was closed, because by then the port was speaking for the new one.
     */
    function discardPlayback(): void {
        cancelFocus();
        dropNotice();
        const ending = active;
        if (!ending) return;
        active = null;
        stopWatching(ending);
        heard(ending);
        ending.player?.destroy();
        ending.player = null;
        ending.surface.close();
    }

    /**
     * Notice when a play that was asked for does not happen.
     *
     * The request comes from the content's script. The learner's click happened in
     * ANOTHER document, and whether that counts as a gesture for this page's player is
     * the browser's decision. When it does not, the player stays paused and says nothing
     * — so the absence of a `play` event is the only signal there is.
     */
    function expectPlay(current: MediaSession, playback: Playback): void {
        if (playback.playing || !playback.surface.offerPlay) return;
        if (playback.watchdog !== null) stopTimer(playback.watchdog);
        playback.watchdog = startTimer(() => {
            playback.watchdog = null;
            if (active !== playback || playback.playing) return;
            // An embed the learner started, in its own place, has the provider's button under
            // their hand as it always had. Nothing of this page's is drawn over that.
            if (!(playback.passive && playback.surface.inline)) {
                playback.surface.offerPlay?.(() => {
                    playback.player?.play();
                    // The press is waited on as any other play is: a provider may not start
                    // for it either, and the control it took away has to come back.
                    expectPlay(current, playback);
                });
            }
            // Not fatal: the video is there and one click from playing. The content is
            // told so it can point at the button rather than at a stalled clock.
            tell(current, playback, { action: 'error', code: 'play_blocked', fatal: false });
        }, playGraceMs);
    }

    /** Send an event stamped with the playback it belongs to. */
    function tell(current: MediaSession, playback: Playback, event: Record<string, unknown>): void {
        send(current, playback.id === undefined ? event : { ...event, playbackId: playback.id });
    }

    /** News of the player, or of its end: the wait for a first word from it is over. */
    function report(current: MediaSession, playback: Playback, event: Record<string, unknown>): void {
        heard(playback);
        if (event.action === 'error') playback.surface.showFallback?.(true);
        if (event.action === 'ready' || event.action === 'play') playback.surface.showFallback?.(false);
        tell(current, playback, event);
    }

    /**
     * Where what was asked for lives on a page of its own: a provider's page for it, rebuilt
     * from the id. A link in this page's own chrome is this page vouching for where it
     * leads, so an address the content chose is never put under one; that stays a link in
     * the content.
     */
    function linkFor(request: OpenCommand): string | null {
        const known =
            request.url === undefined
                ? { provider: request.provider as string, resourceId: request.videoId as string }
                : parseExternalMedia(request.url);
        return (known && getProvider(known.provider)?.buildWatchUrl(known.resourceId)) ?? null;
    }

    function dropNotice(): void {
        const shown = notice;
        notice = null;
        shown?.close();
    }

    /**
     * Nothing was opened, and nothing that was open is touched. The learner is told here as
     * well as in the content, because only a link on this page opens a tab that works.
     */
    function refuse(current: MediaSession, request: OpenCommand, code: string): void {
        send(current, {
            action: 'error',
            code,
            fatal: true,
            ...(request.playbackId === undefined ? {} : { playbackId: request.playbackId }),
        });
        dropNotice();
        const link = linkFor(request);
        if (!link) return;
        const surface = createSurface({
            doc,
            translate,
            link,
            message: translate('This content cannot be shown here.'),
            onClose: () => {
                if (notice === surface) notice = null;
            },
        });
        notice = surface;
        surface.focus?.();
    }

    /**
     * Another video in the player that is mounted. The protocol could only ask that some
     * provider would call it an id; which provider is mounted is known here.
     */
    function load(current: MediaSession, playback: Playback, videoId: string, start?: number | null): void {
        if (!playback.player?.load || !playback.provider?.resourceIdPattern.test(videoId)) return;
        if (!playback.ready) {
            playback.next = [videoId, start];
            return;
        }
        stopWatching(playback);
        playback.playing = false;
        // The playback keeps its id, so a time the player reported for the video before, and
        // that is still on its way, would be taken for this one's.
        playback.loading = true;
        playback.surface.relink?.(playback.provider.buildWatchUrl(videoId) as string);
        playback.player.load(videoId, start ?? undefined);
        // It plays as it loads, where the browser lets it.
        expectPlay(current, playback);
    }

    function open(current: MediaSession, request: OpenCommand): void {
        // What to mount: a player this host can drive, or a frame the learner drives.
        let dialect: ReturnType<typeof getDialect> = null;
        let src: string | null = null;
        let provider: ProviderDefinition | null = null;
        if (request.url !== undefined) {
            src = resolveEmbedUrl(request.url, location, policy);
        } else {
            provider = getProvider(request.provider as string);
            if (provider && mayShowProvider(provider, policy)) {
                dialect = getDialect(provider.id);
                // Embeddable is not the same as controllable: a provider with no dialect can
                // be shown but not driven, and saying so beats opening a player that ignores
                // whoever meant to drive it.
                if (!dialect && !request.passive) {
                    refuse(current, request, 'unsupported_provider');
                    return;
                }
                if (!dialect) src = provider.buildCanonicalEmbedUrl(request.videoId as string, request.player);
            }
        }
        if (!dialect && !src) {
            refuse(current, request, 'blocked');
            return;
        }

        discardPlayback();

        const playback: Playback = {
            id: request.playbackId,
            surface: null as never,
            player: null,
            provider,
            passive: !!request.passive,
            unvisited: false,
            playing: false,
            loading: false,
            ready: false,
            watchdog: null,
            silence: null,
        };
        active = playback;

        playback.surface = createSurface({
            doc,
            translate,
            link: linkFor(request),
            slot: request.slot,
            hidden: request.hidden,
            // The learner closing the surface has to reach the iDevice, or its question
            // clock keeps running against a video that is no longer there. Only while this
            // is still the current playback: a surface closed BY a replacement is not news.
            onClose: () => {
                if (active !== playback) return;
                active = null;
                stopWatching(playback);
                playback.player?.destroy();
                playback.player = null;
                report(current, playback, { action: 'closed' });
            },
        });

        // Said with `ready`, so that content which asked for a place knows whether to look
        // for its video there or beside it.
        const placed = playback.surface.inline ? { inline: true } : {};

        if (!dialect) {
            playback.player = mountFrame({
                container: playback.surface.body() as never,
                doc: doc as never,
                src: src as string,
            });
            // Nothing in that frame will ever speak to us, so this is all there is to say.
            report(current, playback, { action: 'ready', ...placed });
            visit(playback, request.hidden);
            return;
        }

        // A learner who asked to watch something is taken to where it opened; a video an
        // activity is driving leaves them where the activity is.
        if (request.passive) visit(playback, request.hidden);

        playback.player = mountPlayer({
            container: playback.surface.body() as never,
            doc: doc as never,
            win: win as never,
            dialect,
            videoId: request.videoId as string,
            origin,
            start: request.start,
            autoplay: request.autoplay,
            // Only in the content's own place, where the content has its own layer over the
            // player. In a panel nothing covers it, and its controls are all there is.
            controls: playback.surface.inline ? request.controls : undefined,
            on: {
                ready: duration => {
                    playback.ready = true;
                    report(current, playback, { action: 'ready', duration, ...placed });
                    const { next } = playback;
                    playback.next = undefined;
                    if (next) load(current, playback, ...next);
                    // An autoplaying open is a play request like any other, and refused
                    // like any other. Counted from here: before this the player was
                    // still loading, and a slow network is not a refusal.
                    else if (request.autoplay) expectPlay(current, playback);
                },
                play: () => {
                    playback.playing = true;
                    playback.loading = false;
                    stopWatching(playback);
                    report(current, playback, { action: 'play' });
                },
                pause: () => {
                    playback.playing = false;
                    report(current, playback, { action: 'pause' });
                },
                ended: () => {
                    playback.playing = false;
                    report(current, playback, { action: 'ended' });
                },
                error: (code, fatal) => {
                    // An activity has its own answer to a video that may not be embedded,
                    // drawn where its player goes: under this one, which gets out of the way.
                    // Told as a refusal is, in one word that is the last about this playback.
                    if (fatal && playback.surface.inline && !playback.passive) {
                        discardPlayback();
                        tell(current, playback, { action: 'error', code, fatal: true });
                        return;
                    }
                    report(current, playback, { action: 'error', code, fatal: false });
                },
                time: (currentTime, duration) => {
                    if (playback.loading) return;
                    // A time without a duration is not yet a useful report, and the protocol
                    // requires both.
                    if (typeof currentTime !== 'number' || typeof duration !== 'number' || duration <= 0) return;
                    report(current, playback, { action: 'timeupdate', currentTime, duration });
                },
            },
        });

        // Not fatal: the surface stays, with whatever the frame shows, until the learner
        // closes it; and a player that answers after all carries on as if it had in time.
        playback.silence = startTimer(() => {
            playback.silence = null;
            if (active === playback) report(current, playback, { action: 'error', code: 'no_response', fatal: false });
        }, readyGraceMs);
    }

    function dispatch(current: MediaSession, raw: unknown): void {
        if (detached) return;
        const command = raw as Record<string, unknown>;

        switch (command.action) {
            case 'open':
                open(current, command as unknown as OpenCommand);
                return;
            case 'place':
                if (active && command.playbackId === active.id) {
                    active.surface.place?.(command as MediaPlacement);
                    if (active.unvisited) visit(active, command.hidden);
                }
                return;
            case 'load':
                // Part of what a host says it does when it says it places videos; one that
                // did not say so does neither.
                if (options.inlineFrame && active && command.playbackId === active.id) {
                    load(current, active, command.videoId as string, command.start as number | null | undefined);
                }
                return;
            case 'play':
                if (!active) return;
                active.player?.play();
                expectPlay(current, active);
                return;
            case 'pause':
                if (active) stopWatching(active);
                active?.player?.pause();
                return;
            case 'mute':
            case 'unmute':
                active?.player?.setMuted(command.action === 'mute');
                return;
            case 'seek':
                active?.player?.seek(command.t as number);
                return;
            case 'close':
                active?.surface.close(); // reports `closed` through the surface's own callback
                return;
            default:
                return;
        }
    }

    function onWindowMessage(event: unknown): void {
        if (detached) return;
        session.handleWindowMessage(event as { source?: unknown; data?: unknown });
    }

    /**
     * The content frame loaded a document.
     *
     * A document announces itself while it is still loading or long after, so `load` on
     * its own says nothing — the announcement says which: a session whose document had
     * not finished loading is completed by the next `load`; one whose document had is
     * REPLACED by it. The replaced document's player goes with it, whether or not the new
     * page ever asks for a video of its own.
     */
    function onFrameLoad(): void {
        if (detached) return;
        links?.close();
        links = offerLinkPort(options.inlineFrame, options.download);
        const current = session.current();
        if (!current) return;
        if (!current.loaded) {
            current.loaded = true;
            return;
        }
        session.teardown();
    }

    win.addEventListener('message', onWindowMessage);
    frame?.addEventListener('load', onFrameLoad);

    return {
        close() {
            dropNotice();
            active?.surface.close();
            cancelFocus();
        },
        detach() {
            if (detached) return;
            detached = true;
            links?.close();
            win.removeEventListener('message', onWindowMessage);
            frame?.removeEventListener('load', onFrameLoad);
            discardPlayback();
            session.teardown();
        },
    };
}
