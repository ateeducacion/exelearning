/**
 * The media session: pairing a content document with a private command channel.
 *
 * This is the trust boundary, and it is deliberately DOM-free so the part with the
 * security consequences can be tested without a DOM engine.
 *
 * The model, in one paragraph. The content document announces itself with a `hello`
 * carrying an id it chose. The host answers on the window with a `welcome` and, crucially,
 * **transfers one end of a fresh `MessageChannel`**. Every command after that travels over
 * that port and nowhere else. Possession of the port IS the authorisation: it was handed
 * to exactly one document, and no other party can post on it.
 *
 * Two rules do the work:
 *
 *  - a `hello` is honoured only from the registered content window, matched by IDENTITY.
 *    An opaque document reports `event.origin` as the string "null", so origin cannot be
 *    the anchor — it would either admit every opaque window or none.
 *  - a NEW `helloId` means a new document in that same window. The previous session is
 *    torn down and its port closed before a fresh one is issued, so an arriving document
 *    never inherits a channel granted to its predecessor.
 */
import { INLINE_SLOT, INLINE_SLOT_V2, MEDIA_TYPE, PROTOCOL_VERSION } from '../protocol/messages';
import { validateMediaCommand } from '../protocol/schemas';

export interface MediaPort {
    postMessage(message: unknown): void;
    start?(): void;
    close?(): void;
    onmessage: ((event: { data: unknown }) => void) | null;
}

export interface MediaChannel {
    port1: MediaPort;
    port2: MediaPort;
}

export interface MediaSession {
    /** The id the content document chose for this pairing. */
    helloId: string;
    /** The host's end of the private channel. */
    port: MediaPort;
    /**
     * Whether the document had finished loading when it announced itself. The host uses
     * it to tell the frame `load` that completes this document from one that replaces it.
     * Reported by the content, so it decides nothing but the lifetime of its own player.
     */
    loaded: boolean;
}

export interface MediaSessionOptions {
    /** The content document's window; the only sender a `hello` is accepted from. */
    contentWindow: { postMessage(message: unknown, targetOrigin: string, transfer?: unknown[]): void };
    createChannel(): MediaChannel;
    inline?: boolean;
    /**
     * A validated command arrived on the private port.
     *
     * There is no capability token, and its absence is the decision rather than an
     * omission. The port was transferred to exactly one document, so a command arriving
     * on it is that document talking; a token layered on top would authenticate a channel
     * that is already exclusive.
     */
    onCommand(session: MediaSession, command: unknown): void;
    /** Called before a session's port is closed, so the caller can release its resources. */
    onTeardown?(session: MediaSession): void;
}

export interface MediaSessionHost {
    /** Feed it window messages; it acts only on a well-formed `hello` from its window. */
    handleWindowMessage(event: { source?: unknown; data?: unknown } | null | undefined): void;
    current(): MediaSession | null;
    /** End the current session, closing its port. Idempotent. */
    teardown(): void;
}

function isHello(data: unknown): data is { helloId: string; loaded?: unknown } {
    if (typeof data !== 'object' || data === null) return false;
    const message = data as Record<string, unknown>;
    return (
        message.type === MEDIA_TYPE &&
        message.v === PROTOCOL_VERSION &&
        message.action === 'hello' &&
        typeof message.helloId === 'string' &&
        message.helloId.length > 0 &&
        message.helloId.length <= 128
    );
}

export function createMediaSessionHost(options: MediaSessionOptions): MediaSessionHost {
    const { contentWindow, createChannel, onCommand, onTeardown } = options;
    let session: MediaSession | null = null;

    function end(): void {
        if (!session) return;
        const ending = session;
        // Cleared first: a command already queued on the port must not find a live
        // session while the caller is releasing its resources.
        session = null;
        ending.port.onmessage = null;
        onTeardown?.(ending);
        ending.port.close?.();
    }

    function pair(helloId: string, loaded: boolean): void {
        const channel = createChannel();
        const paired: MediaSession = { helloId, port: channel.port1, loaded };
        session = paired;

        channel.port1.onmessage = event => {
            // Stale-port guard: `end()` nulls this handler, but a port implementation that
            // delivers a queued message anyway must not be able to reach a newer session.
            if (session !== paired) return;
            if (!validateMediaCommand(event?.data)) return;
            onCommand(paired, event.data);
        };
        channel.port1.start?.();

        // targetOrigin '*' because an opaque document has no stable origin to address; the
        // child authenticates US by window identity, exactly as we do it.
        const capabilities = options.inline ? [INLINE_SLOT, INLINE_SLOT_V2] : [];
        contentWindow.postMessage(
            { type: MEDIA_TYPE, v: PROTOCOL_VERSION, action: 'welcome', helloId, capabilities },
            '*',
            [channel.port2],
        );
    }

    return {
        handleWindowMessage(event) {
            if (!event || event.source !== contentWindow) return;
            if (!isHello(event.data)) return;

            // The child retries its announcement until answered, so a repeat of the id we
            // are already paired with is that retry, not a new document.
            if (session?.helloId === event.data.helloId) return;

            end();
            pair(event.data.helloId, event.data.loaded === true);
        },

        current: () => session,
        teardown: end,
    };
}
