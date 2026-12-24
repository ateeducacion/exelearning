/**
 * The closed message vocabulary spoken between untrusted content and its trusted host.
 *
 * One family: the content asks the host to show something beside it, over a private
 * MessageChannel, and hears back what became of it. An ordinary embed may include a
 * rectangle in its own viewport. Only the host knows where the content frame is.
 *
 * Everything is a closed enum. An unknown `action` is dropped before any work happens,
 * so adding a message is a deliberate act rather than an accident of shape.
 */

export const PROTOCOL_VERSION = 1;

/** A host can place a passive embed in the content viewport. This grants no additional authority. */
export const INLINE_SLOT = 'inline-slot-v1';

/**
 * A host also places a video an activity drives, takes a `place` that says more than a
 * rectangle, and takes `load`. Advertised exactly when `INLINE_SLOT` is. A host that does not
 * advertise it drops or misreads everything marked with it below, so the content sends none
 * of it to such a host.
 */
export const INLINE_SLOT_V2 = 'inline-slot-v2';

/** Namespace on the wire. */
export const MEDIA_TYPE = 'exe-media';

/** Content → host, over the private port. */
export const MEDIA_COMMANDS = [
    'open',
    'play',
    'pause',
    'seek',
    'mute',
    'unmute',
    'close',
    'place',
    // Needs `INLINE_SLOT_V2`.
    'load',
] as const;

/** Host → content, over the private port. */
export const MEDIA_EVENTS = ['ready', 'play', 'pause', 'ended', 'timeupdate', 'error', 'closed'] as const;

/**
 * Where a host that prepares the content document itself puts the address of a provider's
 * frame, in place of `src` (`host/defer-frames`), so the browser asks the provider for
 * nothing while it parses the document. The child reads it as it reads `src`.
 */
export const DEFERRED_SRC_ATTR = 'data-exe-embed-src';

/** CSS pixels relative to the content viewport, never the trusted page. */
export interface MediaSlot {
    left: number;
    top: number;
    width: number;
    height: number;
}

/** The most rectangles one `place` may cut out of the player. */
export const MAX_HOLES = 8;

/**
 * What a `place` says. It says all of it every time, and nothing is kept from the one
 * before: absent means shown, the whole slot, nothing cut out, and a player that takes the
 * pointer. Every rectangle is measured as the slot is, in the content viewport. Everything
 * but a bare `slot` needs `INLINE_SLOT_V2`.
 */
export interface MediaPlacement {
    /** Where the player is. Required unless `hidden` is true. */
    slot?: MediaSlot;
    /** The part of the slot that the content's scrolling containers leave in view. */
    clip?: MediaSlot;
    /** What the content paints over the slot: cut out of the player, for the eye and the pointer. */
    holes?: MediaSlot[];
    /** No picture. Playback and sound go on. */
    hidden?: boolean;
    /** The content has a see-through layer over the slot: neither pointer nor keyboard reaches the player. */
    through?: boolean;
}

/** What an `open` that names a registry provider may add for a host with `INLINE_SLOT_V2`. */
export interface InlineOpen {
    /** Asks for the inline surface, whether or not the open is `passive`. */
    slot?: MediaSlot;
    /**
     * True: the inline surface, unseen until a `place` shows it. The way to ask for it for an
     * element that has no box yet, so the slot may be left out.
     */
    hidden?: boolean;
    /** False: the picture alone, without the provider's own controls. */
    controls?: boolean;
    /** The player an address named, for a provider whose registry entry has a `playerPattern`. */
    player?: string;
}

export type MediaCommand = (typeof MEDIA_COMMANDS)[number];
export type MediaEvent = (typeof MEDIA_EVENTS)[number];

export function isMediaCommand(value: unknown): value is MediaCommand {
    return typeof value === 'string' && (MEDIA_COMMANDS as readonly string[]).includes(value);
}

export function isMediaEvent(value: unknown): value is MediaEvent {
    return typeof value === 'string' && (MEDIA_EVENTS as readonly string[]).includes(value);
}
