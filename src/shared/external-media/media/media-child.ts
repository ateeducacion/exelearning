/**
 * The content side: announce, pair, hand the caller a controller.
 *
 * Two callers, one channel. An interactive-video iDevice asks "play this video and let me
 * drive it"; the facade an ordinary embed becomes in a sandboxed document (`child/facade`)
 * asks "show this beside me" and drives nothing. Both get the same controller.
 *
 * The handshake is announce-and-wait: nothing here happens until someone asks, and nobody
 * waits for ever. If no host answers in time the caller gets `null` and can say so in its
 * own terms rather than leaving the learner looking at a frozen control; the next caller
 * announces afresh, because a host may have arrived since.
 */
import { follow, type Measured, watchSlot } from '../child/follow';
import { INLINE_SLOT, INLINE_SLOT_V2, MEDIA_TYPE, PROTOCOL_VERSION } from '../protocol/messages';
import { createControllerFactory, type MediaController, type MediaPortLike, type OpenOptions } from './controller';

export interface MediaBridgeOptions {
    win: {
        parent?: { postMessage(message: unknown, targetOrigin: string): void };
        document?: { readyState?: string };
        addEventListener(type: string, listener: (event: unknown) => void): void;
        removeEventListener(type: string, listener: (event: unknown) => void): void;
    };
    /** Injected so the handshake is deterministic under test. */
    createHelloId(): string;
    /** A fresh id per opened video; defaults to the controller factory's own. */
    createPlaybackId?(): string;
    /** How long an announcement may go unanswered before there is taken to be no host. */
    helloTimeoutMs?: number;
    /** Injected so the wait is deterministic under test. */
    setTimeout?(handler: () => void, ms: number): unknown;
}

/**
 * A host answers an announcement as soon as it is delivered, so this is generous. Being
 * wrong costs one press: the learner is told, and pressing again asks again.
 */
export const DEFAULT_HELLO_TIMEOUT_MS = 3000;

/**
 * What to open, and the element of the page it has a place in, if it has one. Where that is
 * is measured here, once the host has answered, and from then on (`child/follow`).
 */
export type OpenMediaRequest = OpenOptions & { element?: Element | null };

export interface MediaBridge {
    /**
     * The page's one session, established on first use.
     * @returns the private port, or null when no host answers.
     */
    session(): Promise<MediaPortLike | null>;
    /** @returns a controller for the opened video, or null when there is no host. */
    openMedia(request: OpenMediaRequest): Promise<MediaController | null>;
}

export function createMediaBridge(options: MediaBridgeOptions): MediaBridge {
    const { win, createHelloId, createPlaybackId } = options;
    const helloTimeoutMs = options.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
    const startTimer = options.setTimeout ?? ((handler, ms) => setTimeout(handler, ms));
    const controllers = createControllerFactory({ createPlaybackId });
    // One handshake per page: many embeds, one parent, one transferred port. What the host
    // said it takes is kept as it said it.
    let capabilities: unknown;
    let pending: Promise<MediaPortLike | null> | null = null;
    let current: MediaController | null = null;
    let leaving = false;

    /**
     * Close what is playing when this document goes away.
     *
     * The host's player sits OUTSIDE the document that asked for it, so navigating to the
     * next page of a package would otherwise leave the previous page's video playing
     * beside content that no longer has anything to do with it. The host has a rule of
     * its own for a document that leaves without saying so; this is the polite half.
     */
    function closeOnLeave(): void {
        if (leaving) return;
        leaving = true;
        win.addEventListener('pagehide', () => current?.close());
    }

    function establish(): Promise<MediaPortLike | null> {
        const parent = win.parent;
        // Unframed, or framed by nothing that can hear us. Not an error: a package opened
        // directly has no host, and the caller is told so with a null.
        if (!parent) return Promise.resolve(null);

        return new Promise<MediaPortLike | null>(resolve => {
            const helloId = createHelloId();
            let settled = false;

            function onMessage(event: unknown): void {
                if (settled) return;
                const message = event as { source?: unknown; data?: unknown; ports?: unknown[] };
                // Window identity is the only trust anchor available: this document is
                // opaque, so its own `event.origin` is the string "null" and so is the
                // host's view of us.
                if (message?.source !== parent) return;

                const data = message.data as Record<string, unknown> | null | undefined;
                if (!data || data.type !== MEDIA_TYPE || data.v !== PROTOCOL_VERSION) return;
                if (data.action !== 'welcome' || data.helloId !== helloId) return;

                // A welcome with no transferred port is not a session: there would be
                // nothing to talk over, and accepting it would strand the caller.
                const port = message.ports?.[0] as MediaPortLike | undefined;
                if (!port) return;
                capabilities = data.capabilities;

                settled = true;
                win.removeEventListener('message', onMessage);
                resolve(port);
            }

            win.addEventListener('message', onMessage);
            startTimer(() => {
                if (settled) return;
                settled = true;
                win.removeEventListener('message', onMessage);
                // Forgotten, so that whoever asks next announces again.
                pending = null;
                resolve(null);
            }, helloTimeoutMs);
            try {
                parent.postMessage(
                    {
                        type: MEDIA_TYPE,
                        v: PROTOCOL_VERSION,
                        action: 'hello',
                        helloId,
                        // Lets the host tell the `load` that completes THIS document from
                        // the one that replaces it. See media-host's navigation rule.
                        loaded: win.document?.readyState === 'complete',
                    },
                    '*',
                );
            } catch {
                // An unreachable parent is simply the no-host case, and the wait above
                // ends it.
            }
        });
    }

    return {
        session() {
            pending ??= establish();
            return pending;
        },

        async openMedia(request) {
            const port = await this.session();
            if (!port) return null;

            // The old controller stops tracking its slot even if the host refuses the replacement.
            current?.close();
            const has = (name: string) => Array.isArray(capabilities) && capabilities.includes(name);
            const more = has(INLINE_SLOT_V2);
            const media = controllers.create(port, has(INLINE_SLOT), more);
            current = media;
            closeOnLeave();

            // The controller sends what it knows of a request, and the element is not that.
            const { element } = request;
            const passive = 'passive' in request && request.passive;
            // A host that only takes a rectangle takes it for an embed nobody drives.
            const measure = element && (more || passive) ? watchSlot(element, !more) : undefined;
            const first = measure?.();
            // Out of the document, or an embed nobody drives that has no box: there is no
            // place for it in the page, and what was playing there is closed.
            const lost = (measured: Measured) => measured === undefined || (passive && !measured);
            if (!element || !measure || lost(first)) {
                media.open(request);
                return media;
            }

            // Unseen, and then all of where it is in the same breath: an open cannot say how
            // much of the element shows, and a player must not flash over what covers it.
            media.open(Object.assign({}, request, more ? { hidden: true } : { slot: first?.slot }));
            if (!media.inline) return media;
            if (more && first) media.place(first);
            const stop = follow(
                element,
                measure,
                measured => {
                    if (lost(measured)) {
                        stop();
                        media.close();
                    } else media.place(measured ?? { hidden: true });
                },
                first,
            );
            media.on('closed', stop);
            media.on('error', event => {
                if ((event as { fatal?: boolean }).fatal) stop();
            });
            media.on('ready', () => {
                if (!media.inline) stop();
            });
            return media;
        },
    };
}
