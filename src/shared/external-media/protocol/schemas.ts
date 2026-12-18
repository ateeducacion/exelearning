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
import { getProvider } from '../providers/registry';
import { MEDIA_TYPE, PROTOCOL_VERSION, isMediaCommand, isMediaEvent, type MediaSlot } from './messages';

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
            return isPlaybackId(data.playbackId) && isMediaSlot(data.slot);
        case 'open': {
            if (
                data.slot !== undefined &&
                (data.passive !== true ||
                    data.url !== undefined ||
                    !isPlaybackId(data.playbackId) ||
                    !isMediaSlot(data.slot))
            )
                return false;
            if (!(data.start === undefined || data.start === null || isTime(data.start))) return false;
            if (!hasValidPlaybackId(data)) return false;
            if (!(data.passive === undefined || typeof data.passive === 'boolean')) return false;
            // Something the registry has no name for: the content names its URL and the
            // host's own policy decides (host/url-policy.ts). Only bounded here, and never
            // mixed with the other shape, so there is one reading of every `open`.
            if (data.url !== undefined) {
                if (data.provider !== undefined || data.videoId !== undefined) return false;
                return typeof data.url === 'string' && data.url.length > 0 && data.url.length <= MAX_URL_LENGTH;
            }
            // The provider and its id are checked against the registry, not merely typed
            // as strings. The id check is the load-bearing half: this value is pasted into
            // a provider URL template, so an id that escapes its shape is the whole attack.
            // The registry is also the single place that knows which providers exist, so
            // this does not restate a second allowlist that could drift from it.
            if (typeof data.provider !== 'string' || typeof data.videoId !== 'string') return false;
            const provider = getProvider(data.provider);
            return !!provider && provider.resourceIdPattern.test(data.videoId);
        }
        case 'seek':
            return isTime(data.t);
        default:
            return true; // play / pause / close carry no payload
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
            return data.duration === undefined || data.duration === null || isTime(data.duration);
        case 'error':
            return typeof data.code === 'string' && typeof data.fatal === 'boolean';
        default:
            return true;
    }
}
