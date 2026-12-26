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
import { type InlineOpen, MEDIA_TYPE, type MediaPlacement, PROTOCOL_VERSION } from '../protocol/messages';
import { validateMediaEvent } from '../protocol/schemas';

export interface MediaPortLike {
    postMessage(message: unknown): void;
    start?(): void;
    onmessage: ((event: { data: unknown }) => void) | null;
}

/** A video the registry knows, by provider and id: the host builds its URL. */
export interface ProviderOpenOptions extends InlineOpen {
    provider: string;
    videoId: string;
    start?: number;
    autoplay?: boolean;
    /**
     * True when the caller will not drive the player: an ordinary embed. The host may then
     * show a provider it can display but not control.
     */
    passive?: boolean;
    /** The address as written: what a host that knows of no players is sent in place of one. */
    address?: string;
}

/** Anything else the author embedded, by URL: the host's policy decides whether to show it. */
export interface UrlOpenOptions {
    url: string;
}

export type OpenOptions = ProviderOpenOptions | UrlOpenOptions;

export type MediaListener = (payload: unknown) => void;

export interface MediaController {
    /**
     * Whether the host was asked to put this player in the content, and has not said it is
     * somewhere else.
     */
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
    /** Where the player is now, and how much of it shows: all of it, every time. */
    place(placement: MediaPlacement): void;
    /**
     * Put another video of the same provider in the player that is open. Only a YouTube
     * player acts on it.
     * @returns false when the host does not take it or nothing is open, and the video has to
     *   be opened instead. True says the command was sent, not that the player changed.
     */
    load(videoId: string, start?: number): boolean;
    close(): void;
    /** True once a newer controller took over the port. */
    isRetired(): boolean;
}

export interface ControllerFactory {
    /**
     * Create a controller and make it the page's active one, superseding any previous.
     * `slots`: the host puts a passive embed in a slot. `more`: it also places a video that
     * is driven, hears more of a placement than a rectangle, and loads.
     */
    create(port: MediaPortLike, slots?: boolean, more?: boolean): MediaController;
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

    function build(port: MediaPortLike, slots: boolean, more: boolean) {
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
        /** Whether the open that is current asked for the inline surface. */
        let inline = false;

        function emit(event: string, payload: unknown): void {
            for (const listener of listeners.get(event) ?? []) {
                try {
                    listener(payload);
                } catch {
                    // A listener that throws is the iDevice's problem, not the port's.
                }
            }
        }

        function send(command: object): void {
            if (retired) return;
            // No capability token: the port this goes down was transferred to exactly one
            // document, so possession of it IS the authorisation. And no check of the command
            // here: the host checks every one it is sent and drops what it rejects, and the
            // same check in the page's script only made that script bigger.
            port.postMessage(Object.assign({}, command, { type: MEDIA_TYPE, v: PROTOCOL_VERSION }));
        }

        const controller: MediaController = {
            get inline() {
                return inline;
            },
            playbackId: () => playbackId,
            on(event, listener) {
                listeners.set(event, [...(listeners.get(event) ?? []), listener]);
                // Taken over before this listener came, as the first of two videos opened in
                // one task is: it is told now.
                if (retired) superseded();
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
                inline = false;
                // By its address: something the registry has no name for, or a player that
                // is news to this host, which gets what it got before there were players.
                const url = 'url' in options ? options.url : !more && options.player ? options.address : undefined;
                if (url || 'url' in options) {
                    send({ action: 'open', url, playbackId });
                    return;
                }
                // A host that only takes slots takes them for a passive embed, and refuses
                // an open that has one and is not.
                const slot = more || (slots && options.passive) ? options.slot : undefined;
                inline = !!slot || (more && !!options.hidden);
                send(
                    Object.assign(
                        {
                            action: 'open',
                            provider: options.provider,
                            videoId: options.videoId,
                            start: options.start,
                            autoplay: options.autoplay,
                            passive: options.passive,
                            slot,
                            playbackId,
                        },
                        more && { hidden: options.hidden, controls: options.controls, player: options.player },
                    ),
                );
            },
            play: () => send({ action: 'play' }),
            pause: () => send({ action: 'pause' }),
            setMuted: muted => send({ action: muted ? 'mute' : 'unmute' }),
            seek: seconds => send({ action: 'seek', t: seconds }),
            place: placement => {
                if (!inline) return;
                if (more) send(Object.assign({ action: 'place' }, placement, { playbackId }));
                else if (placement.slot) send({ action: 'place', slot: placement.slot, playbackId });
            },
            load(videoId, start) {
                if (!more || !playbackId) return false;
                send({ action: 'load', videoId, start, playbackId });
                return true;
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
            // A host that says where it put the player is believed. One from before it
            // could say did as it was asked.
            if (more && message.action === 'ready' && message.inline !== true) inline = false;

            emit(message.action as string, message);
        }

        /** Tell whoever listens that another video took the player, and nothing after that. */
        function superseded(): void {
            emit('closed', { type: MEDIA_TYPE, v: PROTOCOL_VERSION, action: 'closed', superseded: true });
            listeners.clear();
        }

        function retire(): void {
            if (retired) return;
            superseded();
            retired = true;
        }

        return { controller, deliver, retire };
    }

    return {
        create(port, slots = false, more = false) {
            const built = build(port, slots, more);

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
