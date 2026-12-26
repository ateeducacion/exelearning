/**
 * Strict per-message validation.
 *
 * Deliberately absent: nonce, replay protection and timestamp validation. Once the
 * private `MessagePort` has been transferred, the only party that can send on it is the
 * child — which is the untrusted party already. Replaying one of its own messages is
 * indistinguishable from it simply sending that message again, so the machinery bought
 * no guarantee while costing six repositories a maintenance burden.
 *
 * What does carry weight, and is enforced here: a namespaced and versioned envelope, a
 * closed action enum, and per-action argument checks with finite numeric bounds.
 * Message ORIGIN is authenticated by window identity at the transport layer
 * (`event.source`), never by `event.origin` — an opaque origin is the string "null".
 */
import { getProvider, PROVIDERS } from '../providers/registry';
import { MAX_HOLES, MEDIA_TYPE, PROTOCOL_VERSION, isMediaCommand, isMediaEvent, type MediaSlot } from './messages';

/** Upper bound on any time value, in seconds: ~277 hours. Rejects Infinity and NaN. */
const MAX_TIME_SECONDS = 1_000_000;

/**
 * Cap on a URL the content names. Long enough for any real embed; short enough that the
 * port cannot be used to make the host parse megabytes.
 */
export const MAX_URL_LENGTH = 2048;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isFiniteInRange(value: unknown, min: number, max: number): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function isTime(value: unknown): value is number {
    return isFiniteInRange(value, 0, MAX_TIME_SECONDS);
}

/** A time that may be left out, or sent as null by a sender that has none. */
function isOptionalTime(value: unknown): boolean {
    return value === undefined || value === null || isTime(value);
}

/** A flag is true, false or absent: nothing that merely reads as one. */
function isFlag(value: unknown): boolean {
    return value === undefined || typeof value === 'boolean';
}

/**
 * A playback id names ONE `open`, so a host event can be tied to the player it came from.
 *
 * It is not a credential (the port already is one), and it is deliberately not the
 * document's `helloId`: a document opens many videos over one session. Bounded and
 * url-safe so a hostile child cannot use it to carry a payload back to itself through
 * the host.
 */
const PLAYBACK_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isPlaybackId(value: unknown): value is string {
    return typeof value === 'string' && PLAYBACK_ID.test(value);
}

/** Absent is allowed: a child or host from before playback ids simply does not stamp. */
function hasValidPlaybackId(data: Record<string, unknown>): boolean {
    return data.playbackId === undefined || isPlaybackId(data.playbackId);
}

function hasEnvelope(data: unknown, type: string): data is Record<string, unknown> {
    return isRecord(data) && data.type === type;
}

export function isMediaSlot(value: unknown): value is MediaSlot {
    return (
        isRecord(value) &&
        isFiniteInRange(value.left, -65536, 65536) &&
        isFiniteInRange(value.top, -65536, 65536) &&
        isFiniteInRange(value.width, 1, 8192) &&
        isFiniteInRange(value.height, 1, 8192)
    );
}

/** Validate a content → host media command. */
export function validateMediaCommand(data: unknown): boolean {
    if (!hasEnvelope(data, MEDIA_TYPE)) return false;
    if (data.v !== PROTOCOL_VERSION) return false;
    if (!isMediaCommand(data.action)) return false;
    switch (data.action) {
        case 'place':
            // The whole state, every time. Only a hidden player needs no slot: it has no box.
            return (
                isPlaybackId(data.playbackId) &&
                isFlag(data.hidden) &&
                isFlag(data.through) &&
                (data.slot === undefined ? data.hidden === true : isMediaSlot(data.slot)) &&
                (data.clip === undefined || isMediaSlot(data.clip)) &&
                // Copied first: `every` passes over the gaps of a sparse array.
                (data.holes === undefined ||
                    (Array.isArray(data.holes) &&
                        data.holes.length <= MAX_HOLES &&
                        Array.from(data.holes).every(isMediaSlot)))
            );
        case 'load':
            // Which provider is mounted is the host's to know. Here the id only has to be one
            // that some provider's pattern accepts, which bounds it.
            return (
                isPlaybackId(data.playbackId) &&
                isOptionalTime(data.start) &&
                typeof data.videoId === 'string' &&
                PROVIDERS.some(provider => provider.resourceIdPattern.test(data.videoId as string))
            );
        case 'open': {
            if (!isFlag(data.hidden) || !isFlag(data.controls)) return false;
            // The inline surface is asked for with a slot, or hidden and with none yet: for a
            // registry provider only, and by a playback that a `place` can name later.
            if (
                (data.slot !== undefined || data.hidden === true) &&
                (data.url !== undefined ||
                    !isPlaybackId(data.playbackId) ||
                    !(data.slot === undefined || isMediaSlot(data.slot)))
            )
                return false;
            if (!isOptionalTime(data.start)) return false;
            if (!hasValidPlaybackId(data)) return false;
            if (!isFlag(data.passive)) return false;
            // Something the registry has no name for: the content names its URL and the
            // host's own policy decides (host/url-policy.ts). Only bounded here, and never
            // mixed with the other shape, so there is one reading of every `open`.
            if (data.url !== undefined) {
                if (data.provider !== undefined || data.videoId !== undefined || data.player !== undefined)
                    return false;
                return typeof data.url === 'string' && data.url.length > 0 && data.url.length <= MAX_URL_LENGTH;
            }
            // The provider and its id are checked against the registry, not merely typed
            // as strings. The id check is the load-bearing half: this value is pasted into
            // a provider URL template, so an id that escapes its shape is the whole attack.
            // The registry is also the single place that knows which providers exist, so
            // this does not restate a second allowlist that could drift from it.
            if (typeof data.provider !== 'string' || typeof data.videoId !== 'string') return false;
            const provider = getProvider(data.provider);
            if (!provider?.resourceIdPattern.test(data.videoId)) return false;
            // A player id goes into the same template as the video id, and is checked the same way.
            return (
                data.player === undefined ||
                (typeof data.player === 'string' && !!provider.playerPattern?.test(data.player))
            );
        }
        case 'seek':
            return isTime(data.t);
        default:
            return true; // Playback controls carry no payload.
    }
}

/** Validate a host → content media event. */
export function validateMediaEvent(data: unknown): boolean {
    if (!hasEnvelope(data, MEDIA_TYPE)) return false;
    if (data.v !== PROTOCOL_VERSION) return false;
    if (!isMediaEvent(data.action)) return false;
    if (!hasValidPlaybackId(data)) return false;
    switch (data.action) {
        case 'timeupdate':
            return isTime(data.currentTime) && isTime(data.duration);
        case 'ready':
            return isOptionalTime(data.duration) && isFlag(data.inline);
        case 'error':
            return typeof data.code === 'string' && typeof data.fatal === 'boolean';
        default:
            return true;
    }
}
