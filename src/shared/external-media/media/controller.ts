/**
 * The content-side media controller: the API an iDevice drives.
 *
 * It turns neutral calls (`play`, `seek`) into validated protocol messages on the private
 * port, and fans inbound events back out to listeners. DOM-free, like the session it
 * rides on. The time is not asked for: the host reports it in `timeupdate`.
 *
 * The rule that shapes the design is not the command surface but this: a page may hold
 * several videos, while the host runs ONE player over ONE transferred port. Whoever
 * opened last owns it. So a factory owns the port, routes inbound events to the current
 * owner, and tells the previous owner it was superseded, because an iDevice that is no
 * longer driving needs to stop reading a clock that will never advance again.
 */
import { MEDIA_TYPE, PROTOCOL_VERSION, type MediaSlot } from '../protocol/messages';
import { validateMediaCommand, validateMediaEvent } from '../protocol/schemas';

export interface MediaPortLike {
    postMessage(message: unknown): void;
    start?(): void;
    onmessage: ((event: { data: unknown }) => void) | null;
}

/** A video the registry knows, by provider and id: the host builds its URL. */
export interface ProviderOpenOptions {
    provider: string;
    videoId: string;
    start?: number;
    autoplay?: boolean;
    /**
     * True when the caller will not drive the player: an ordinary embed. The host may then
     * show a provider it can display but not control.
     */
    passive?: boolean;
    slot?: MediaSlot;
}

/** Anything else the author embedded, by URL: the host's policy decides whether to show it. */
export interface UrlOpenOptions {
    url: string;
}

export type OpenOptions = ProviderOpenOptions | UrlOpenOptions;

export type MediaListener = (payload: unknown) => void;

export interface MediaController {
    readonly inline: boolean;
    /** The id of this controller's current `open`, or null before the first one. */
    playbackId(): string | null;
    on(event: string, listener: MediaListener): MediaController;
    off(event: string, listener: MediaListener): MediaController;
    open(options: OpenOptions): void;
    play(): void;
    pause(): void;
    seek(seconds: number): void;
    setMuted(muted: boolean): void;
    place(slot: MediaSlot): void;
    close(): void;
    /** True once a newer controller took over the port. */
    isRetired(): boolean;
}

export interface ControllerFactory {
    /** Create a controller and make it the page's active one, superseding any previous. */
    create(port: MediaPortLike, inline?: boolean): MediaController;
}

export interface ControllerFactoryOptions {
    /**
     * A fresh id for each `open`. Injected so tests are deterministic; the default is
     * unique within the page, which is the only scope a playback id has to be unique in.
     */
    createPlaybackId?(): string;
}

export function createControllerFactory(options: ControllerFactoryOptions = {}): ControllerFactory {
    let active: { controller: MediaController; deliver(data: unknown): void; retire(): void } | null = null;
    const bound = new WeakSet<MediaPortLike>();
    let opened = 0;
    const createPlaybackId =
        options.createPlaybackId ??
        (() => {
            opened += 1;
            return `p${opened}-${Math.random().toString(36).slice(2, 10)}`;
        });

    function build(port: MediaPortLike, inline: boolean) {
        const listeners = new Map<string, MediaListener[]>();
        let retired = false;
        /**
         * Which `open` this controller is listening to.
         *
         * One port carries every video the document ever opens, and the host answers
         * asynchronously, so an event already in flight for the PREVIOUS player lands
         * after the next controller has taken over. Without this, the new video's clock
         * is fed the old one's time, and its first event is the old one's `closed`.
         */
        let playbackId: string | null = null;

        function emit(event: string, payload: unknown): void {
            for (const listener of listeners.get(event) ?? []) {
                try {
                    listener(payload);
                } catch {
                    // A listener that throws is the iDevice's problem, not the port's.
                }
            }
        }

        function send(command: Record<string, unknown>): void {
            if (retired) return;
            // No capability token: the port this goes down was transferred to exactly one
            // document, so possession of it IS the authorisation.
            const message = { ...command, type: MEDIA_TYPE, v: PROTOCOL_VERSION };
            if (!validateMediaCommand(message)) return;
            port.postMessage(message);
        }

        const controller: MediaController = {
            inline,
            playbackId: () => playbackId,
            on(event, listener) {
                listeners.set(event, [...(listeners.get(event) ?? []), listener]);
                return controller;
            },
            off(event, listener) {
                listeners.set(
                    event,
                    (listeners.get(event) ?? []).filter(candidate => candidate !== listener),
                );
                return controller;
            },
            open(options) {
                // A re-open is a new playback: whatever the previous one still had in
                // flight must not be read as this one's.
                playbackId = createPlaybackId();
                send(
                    'url' in options
                        ? { action: 'open', url: options.url, playbackId }
                        : {
                              action: 'open',
                              provider: options.provider,
                              videoId: options.videoId,
                              start: options.start,
                              autoplay: options.autoplay,
                              passive: options.passive,
                              slot: inline ? options.slot : undefined,
                              playbackId,
                          },
                );
            },
            play: () => send({ action: 'play' }),
            pause: () => send({ action: 'pause' }),
            setMuted: muted => send({ action: muted ? 'mute' : 'unmute' }),
            seek: seconds => send({ action: 'seek', t: seconds }),
            place: slot => {
                if (inline) send({ action: 'place', slot, playbackId });
            },
            close: () => send({ action: 'close' }),
            isRetired: () => retired,
        };

        function deliver(data: unknown): void {
            if (retired) return;
            if (!validateMediaEvent(data)) return;
            const message = data as Record<string, unknown>;

            // Stamped for another playback: stale. An unstamped event is a host from
            // before playback ids, which cannot be told apart and is taken as before.
            if (message.playbackId !== undefined && message.playbackId !== playbackId) return;

            emit(message.action as string, message);
        }

        function retire(): void {
            if (retired) return;
            emit('closed', { type: MEDIA_TYPE, v: PROTOCOL_VERSION, action: 'closed', superseded: true });
            retired = true;
            listeners.clear();
        }

        return { controller, deliver, retire };
    }

    return {
        create(port, inline = false) {
            const built = build(port, inline);

            if (active && active.controller !== built.controller) active.retire();
            active = built;

            // One handler for the port's lifetime, routing to whoever currently owns it:
            // it closes over `active`, not over a particular controller.
            if (!bound.has(port)) {
                bound.add(port);
                port.onmessage = event => active?.deliver(event?.data);
                port.start?.();
            }

            return built.controller;
        },
    };
}
