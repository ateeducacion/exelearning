/**
 * The closed message vocabulary spoken between untrusted content and its trusted host.
 *
 * One family: the content asks the host to show something beside it, over a private
 * MessageChannel, and hears back what became of it. There is no second family for
 * geometry: nothing the host shows is laid over the content, so the content never has to
 * say where anything is.
 *
 * Everything is a closed enum. An unknown `action` is dropped before any work happens,
 * so adding a message is a deliberate act rather than an accident of shape.
 */

export const PROTOCOL_VERSION = 1;

/** Namespace on the wire. */
export const MEDIA_TYPE = 'exe-media';

/** Content → host, over the private port. */
export const MEDIA_COMMANDS = ['open', 'play', 'pause', 'seek', 'close'] as const;

/** Host → content, over the private port. */
export const MEDIA_EVENTS = ['ready', 'play', 'pause', 'ended', 'timeupdate', 'error', 'closed'] as const;

/**
 * Where a host that prepares the content document itself puts the address of a provider's
 * frame, in place of `src` (`host/defer-frames`), so the browser asks the provider for
 * nothing while it parses the document. The child reads it as it reads `src`.
 */
export const DEFERRED_SRC_ATTR = 'data-exe-embed-src';

export type MediaCommand = (typeof MEDIA_COMMANDS)[number];
export type MediaEvent = (typeof MEDIA_EVENTS)[number];

export function isMediaCommand(value: unknown): value is MediaCommand {
    return typeof value === 'string' && (MEDIA_COMMANDS as readonly string[]).includes(value);
}

export function isMediaEvent(value: unknown): value is MediaEvent {
    return typeof value === 'string' && (MEDIA_EVENTS as readonly string[]).includes(value);
}
