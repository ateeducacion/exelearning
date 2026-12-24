/**
 * The DOM boundary of the media half: mount a player iframe, talk to it in its provider's
 * dialect, report back in neutral terms.
 *
 * It applies and never decides. The URL and the message shapes come from
 * `provider-dialects`, and what may be played at all was settled by the protocol schema
 * before a command ever reached here — so a mistake in this file can only be a wiring
 * mistake, which is what the browser tests cover.
 *
 * Two properties are structural rather than stylistic:
 *
 *  - inbound messages are matched by WINDOW IDENTITY and by the provider's ORIGIN. Identity
 *    tells this player from another one on the page; origin tells this player from
 *    whatever its frame was navigated to afterwards. A frame is a window for life, so a
 *    player that redirected itself elsewhere would still pass the identity check — and
 *    here, unlike with opaque content, the sender has a real origin to check.
 *  - outbound commands are addressed to the provider's origin, never `*`. Here we know
 *    exactly who we are talking to, so there is no reason to shout.
 *
 * There is no command buffering: the providers volunteer time and duration in their event
 * stream, so nothing is asked of them, and commands sent before the player is listening
 * are simply lost, which is what "press play before it loaded" already means.
 */
import { PLAYER_ALLOW, PLAYER_REFERRER_POLICY, PLAYER_SANDBOX } from '../providers/types';
import type { ProviderDialect } from './provider-dialects';

export interface PlayerCallbacks {
    ready?(duration?: number): void;
    play?(): void;
    pause?(): void;
    ended?(): void;
    /** `fatal`: this player will never show the video. */
    error?(code: string, fatal?: boolean): void;
    time?(currentTime?: number, duration?: number): void;
}

interface AdapterElement {
    setAttribute(name: string, value: string): void;
    addEventListener(type: string, listener: () => void): void;
    appendChild(node: unknown): void;
    style: Record<string, string>;
    parentNode?: { removeChild(node: unknown): void } | null;
    contentWindow?: { postMessage(message: unknown, targetOrigin: string): void } | null;
}

export interface MountPlayerOptions {
    container: AdapterElement;
    doc: {
        createElement(tag: string): AdapterElement;
        readonly fullscreenElement?: unknown;
        exitFullscreen?(): unknown;
    };
    win: {
        addEventListener(type: string, listener: (event: unknown) => void): void;
        removeEventListener(type: string, listener: (event: unknown) => void): void;
    };
    dialect: ProviderDialect | null;
    videoId: string;
    /** The embedding page's origin, or '' when there is none to give. */
    origin: string;
    start?: number;
    autoplay?: boolean;
    /** False: without the provider's own controls. */
    controls?: boolean;
    on: PlayerCallbacks;
}

export interface PlayerAdapter {
    play(): void;
    pause(): void;
    seek(seconds: number): void;
    setMuted(muted: boolean): void;
    /** Another video of the same provider in this same frame. Absent where the provider cannot. */
    load?(videoId: string, start?: number): void;
    destroy(): void;
}

/**
 * Everything a player frame is created with except its address.
 *
 * These tokens ARE the isolation, so there is one place that applies them and every frame
 * this host mounts goes through it. `allow-same-origin` is the PROVIDER's own origin, which
 * the same-origin policy keeps apart from this page; `allow-top-navigation` and
 * `allow-modals` are absent, so what is in the frame can neither take the tab away nor
 * raise dialogs over the page. The referrer is the page's origin and nothing more: enough
 * for a provider that refuses anonymous embedding, and never the URL of the activity.
 */
function createPlayerFrame(doc: MountPlayerOptions['doc']): AdapterElement {
    const frame = doc.createElement('iframe');
    frame.setAttribute('sandbox', PLAYER_SANDBOX);
    frame.setAttribute('allow', PLAYER_ALLOW);
    frame.setAttribute('allowfullscreen', '');
    frame.setAttribute('referrerpolicy', PLAYER_REFERRER_POLICY);
    Object.assign(frame.style, { border: '0', width: '100%', height: '100%' });
    return frame;
}

/**
 * Mount a frame the learner drives and this host does not: a provider with no dialect, or
 * an embed the registry has no name for. It answers every command with silence.
 */
export function mountFrame(options: Pick<MountPlayerOptions, 'container' | 'doc'> & { src: string }): PlayerAdapter {
    const frame = createPlayerFrame(options.doc);
    // src last: everything governing the load is set before it starts.
    frame.setAttribute('src', options.src);
    options.container.appendChild(frame);
    return {
        play() {},
        pause() {},
        seek() {},
        setMuted() {},
        destroy: () => frame.parentNode?.removeChild(frame),
    };
}

/** YouTube's numeric player states. Vimeo names its events instead. */
const YOUTUBE_STATE = { ended: 0, playing: 1, paused: 2 } as const;

export function mountPlayer(options: MountPlayerOptions): PlayerAdapter | null {
    const { container, doc, win, videoId, origin, start, autoplay, controls, on } = options;
    // No dialect means this provider cannot be controlled. Refusing here is better than
    // mounting a player that will ignore everything said to it.
    if (!options.dialect) return null;
    const dialect = options.dialect;

    const targetOrigin = dialect.targetOrigin;
    const frame = createPlayerFrame(doc);
    const cache = { currentTime: 0, duration: 0 };
    let destroyed = false;
    let ready = false;

    function post(message: unknown): void {
        if (destroyed || !message) return;
        try {
            frame.contentWindow?.postMessage(JSON.stringify(message), dialect.targetOrigin);
        } catch {
            // The frame is not ready, or is gone. Either way there is nothing to say.
        }
    }

    function signalState(playerState?: number): void {
        if (playerState === YOUTUBE_STATE.playing) on.play?.();
        else if (playerState === YOUTUBE_STATE.paused) on.pause?.();
        else if (playerState === YOUTUBE_STATE.ended) on.ended?.();
    }

    function remember(currentTime?: number, duration?: number): void {
        // Keep the last known values: an update that omits one is not a report of zero.
        if (typeof currentTime === 'number') cache.currentTime = currentTime;
        if (typeof duration === 'number') cache.duration = duration;
        on.time?.(cache.currentTime, cache.duration);
    }

    function onMessage(event: unknown): void {
        if (destroyed) return;
        const message = event as { source?: unknown; origin?: unknown; data?: unknown };
        // Identity: several players post to this same window.
        if (message?.source !== frame.contentWindow) return;
        // Origin: only the provider this frame was pointed at may speak for it.
        if (message.origin !== targetOrigin) return;

        const decoded = dialect.decodeEvent(message.data);
        if (!decoded) return;

        switch (decoded.kind) {
            case 'ready':
                // Once. A player that acknowledges a subscription with another `ready`
                // would be answered with another subscription, without end, and each
                // repeat would reach the host as a fresh start.
                if (ready) break;
                ready = true;
                /**
                 * Subscribe AGAIN, now that the player says it is listening.
                 *
                 * The subscriptions sent on the iframe's `load` are what YouTube needs —
                 * it says nothing until asked — but Vimeo's legacy API accepts them at
                 * that point and wires nothing, because its own `ready` has not fired
                 * yet. Doing both covers the two orders, and the list is an idempotent
                 * `addEventListener` set, so a provider that was already subscribed is
                 * unaffected.
                 */
                for (const command of dialect.subscribeCommands()) post(command);
                on.ready?.(cache.duration || undefined);
                break;
            case 'play':
                on.play?.();
                break;
            case 'pause':
                on.pause?.();
                break;
            case 'ended':
                on.ended?.();
                break;
            case 'error':
                on.error?.(decoded.code, decoded.fatal);
                break;
            case 'info':
                remember(decoded.currentTime, decoded.duration);
                signalState(decoded.playerState);
                break;
            case 'timeupdate':
                remember(decoded.currentTime, decoded.duration);
                break;
            case 'state':
                signalState(decoded.playerState);
                break;
        }
    }

    // src last: everything governing the load is set before it starts.
    frame.setAttribute('src', dialect.buildPlayerUrl(videoId, { origin, start, autoplay, controls }));

    win.addEventListener('message', onMessage);
    // Subscribing before the frame exists would be shouting at nothing; YouTube in
    // particular says nothing at all until it has been asked to.
    frame.addEventListener('load', () => {
        for (const command of dialect.subscribeCommands()) post(command);
    });
    container.appendChild(frame);

    return {
        play: () => post(dialect.encodeCommand('play')),
        pause() {
            // A pause that comes through here is the content's, and it is asking for the
            // learner's attention. The provider's own fullscreen button puts this frame
            // over everything, the content included, so that goes first. A fullscreen
            // that is the host's own (frame and player together) is not this frame's.
            if (doc.fullscreenElement === frame) {
                try {
                    (doc.exitFullscreen?.() as Promise<unknown> | undefined)?.catch?.(() => {});
                } catch {
                    // Refused: the pause still goes out, and the question is still there.
                }
            }
            post(dialect.encodeCommand('pause'));
        },
        setMuted: muted => post(dialect.encodeCommand(muted ? 'mute' : 'unmute')),
        seek: seconds => post(dialect.encodeCommand('seek', seconds)),
        load: dialect.encodeLoad && ((next, from) => post(dialect.encodeLoad?.(next, from))),
        destroy() {
            if (destroyed) return;
            destroyed = true;
            win.removeEventListener('message', onMessage);
            frame.parentNode?.removeChild(frame);
        },
    };
}
