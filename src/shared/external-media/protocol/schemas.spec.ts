import { describe, expect, it } from 'bun:test';
import { isPlaybackId, MAX_URL_LENGTH, validateMediaCommand, validateMediaEvent } from './schemas';

const media = (over: Record<string, unknown>) => ({ type: 'exe-media', v: 1, ...over });

describe('media commands', () => {
    it('accepts each command with its required payload', () => {
        expect(validateMediaCommand(media({ action: 'play' }))).toBe(true);
        expect(validateMediaCommand(media({ action: 'seek', t: 12.5 }))).toBe(true);
        expect(validateMediaCommand(media({ action: 'open', provider: 'youtube', videoId: 'aqz-KE-bpKQ' }))).toBe(true);
    });

    it('accepts finite viewport slots only for identified providers', () => {
        const slot = { left: -12, top: 0.5, width: 400, height: 236 };
        const open = {
            action: 'open',
            passive: true,
            playbackId: 'v1',
            provider: 'youtube',
            videoId: 'aqz-KE-bpKQ',
            slot,
        };
        const move = { action: 'place', playbackId: 'v1', slot };
        expect(validateMediaCommand(media(open))).toBe(true);
        expect(validateMediaCommand(media(move))).toBe(true);
        expect(validateMediaCommand(media({ ...open, passive: false }))).toBe(true);
        expect(validateMediaCommand(media({ ...open, playbackId: undefined }))).toBe(false);
        expect(validateMediaCommand(media({ ...move, playbackId: undefined }))).toBe(false);
        expect(
            validateMediaCommand(media({ ...move, action: 'open', passive: true, url: 'https://example.org/' })),
        ).toBe(false);
        for (const bad of [{ left: '50%' }, { top: Infinity }, { width: 0 }, { height: NaN }, { height: 9000 }]) {
            expect(validateMediaCommand(media({ ...move, slot: { ...slot, ...bad } }))).toBe(false);
            expect(validateMediaCommand(media({ ...open, slot: { ...slot, ...bad } }))).toBe(false);
        }
    });

    it('rejects a wrong protocol version', () => {
        expect(validateMediaCommand({ type: 'exe-media', v: 2, action: 'play' })).toBe(false);
    });

    it('rejects out-of-range or missing arguments', () => {
        expect(validateMediaCommand(media({ action: 'seek', t: -1 }))).toBe(false);
        expect(validateMediaCommand(media({ action: 'seek', t: Number.NaN }))).toBe(false);
        expect(validateMediaCommand(media({ action: 'seek' }))).toBe(false);
        expect(validateMediaCommand(media({ action: 'getCurrentTime' }))).toBe(false);
        expect(validateMediaCommand(media({ action: 'open', provider: 'youtube' }))).toBe(false);
    });

    /**
     * The incumbent policy gated `open` on `isAllowedProvider(provider)` AND
     * `isValidVideoId(provider, videoId)`. The first canonical version accepted any two
     * strings, which is a silent loosening of the kind a rewrite invites: a behaviour
     * with no test, dropped on the way. The id check is the load-bearing
     * half — it is what stops a crafted id from being pasted into a provider URL.
     *
     * The provider set now comes from the registry rather than a second hardcoded list,
     * which does widen it from the incumbent's youtube|vimeo. That widening is deliberate
     * (one source of provider truth) and is recorded, not incidental.
     */
    it('accepts open for each provider the registry knows, with a well-formed id', () => {
        const valid: [string, string][] = [
            ['youtube', 'aqz-KE-bpKQ'],
            ['vimeo', '123456789'],
            ['dailymotion', 'x8abcd1'],
            ['mediateca-madrid', 'abcd1234efgh'],
        ];
        for (const [provider, videoId] of valid) {
            expect(
                validateMediaCommand(media({ action: 'open', provider, videoId })),
                `${provider} should be accepted`,
            ).toBe(true);
        }
    });

    it('rejects open for a provider the registry does not know', () => {
        expect(validateMediaCommand(media({ action: 'open', provider: 'evil.example', videoId: 'aqz-KE-bpKQ' }))).toBe(
            false,
        );
    });

    /** The half that matters: an id shaped to escape the URL template. */
    it.each([
        ['../../evil', 'path traversal'],
        ['aqz-KE-bpKQ/../x', 'traversal inside a valid-looking id'],
        ['aqz KE bpKQ', 'whitespace'],
        ['aqz-KE-bpK', 'too short for youtube'],
        ['', 'empty'],
    ])('rejects open with a malformed youtube id: %s', videoId => {
        expect(validateMediaCommand(media({ action: 'open', provider: 'youtube', videoId }))).toBe(false);
    });

    it('rejects an id that is valid for another provider', () => {
        // A vimeo-shaped numeric id is not a youtube id, and must not be treated as one.
        expect(validateMediaCommand(media({ action: 'open', provider: 'youtube', videoId: '123456789' }))).toBe(false);
    });

    it('rejects an action outside the closed enum', () => {
        expect(validateMediaCommand(media({ action: 'evaluate' }))).toBe(false);
        expect(validateMediaCommand(media({ action: 'hide' }))).toBe(false);
        expect(validateMediaCommand(media({ action: 'show' }))).toBe(false);
    });

    /**
     * An ordinary embed needs no control: `passive` says so, and lets the host show a
     * provider it can display but not drive.
     */
    it('lets an open say it needs no control over the player', () => {
        const open = { action: 'open', provider: 'dailymotion', videoId: 'x8abcd1' };
        expect(validateMediaCommand(media({ ...open, passive: true }))).toBe(true);
        expect(validateMediaCommand(media({ ...open, passive: false }))).toBe(true);
        expect(validateMediaCommand(media({ ...open, passive: 'yes' }))).toBe(false);
    });

    /**
     * An embed the registry has no name for is named by its URL. Whether it may be shown
     * is the host's decision, with the host's policy; here it is only kept in bounds.
     */
    it('accepts an open that names a URL instead of a provider', () => {
        expect(validateMediaCommand(media({ action: 'open', url: 'https://maps.example/embed?x=1' }))).toBe(true);
    });

    it.each([
        ['empty', ''],
        ['not a string', 42],
        ['longer than any real embed', `https://x.example/${'a'.repeat(MAX_URL_LENGTH)}`],
    ])('rejects an open with a URL that is %s', (_label, url) => {
        expect(validateMediaCommand(media({ action: 'open', url }))).toBe(false);
    });

    it('rejects an open that names both a URL and a provider', () => {
        expect(
            validateMediaCommand(
                media({
                    action: 'open',
                    url: 'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ',
                    provider: 'youtube',
                    videoId: 'aqz-KE-bpKQ',
                }),
            ),
        ).toBe(false);
    });
});

describe('media events', () => {
    it('accepts each event with its required payload', () => {
        expect(validateMediaEvent(media({ action: 'ready' }))).toBe(true);
        expect(validateMediaEvent(media({ action: 'ready', duration: 90 }))).toBe(true);
        expect(validateMediaEvent(media({ action: 'timeupdate', currentTime: 1, duration: 90 }))).toBe(true);
        expect(validateMediaEvent(media({ action: 'error', code: 'x', fatal: true }))).toBe(true);
    });

    it('rejects malformed payloads', () => {
        expect(validateMediaEvent(media({ action: 'timeupdate', currentTime: 1 }))).toBe(false);
        expect(validateMediaEvent(media({ action: 'error', code: 'x' }))).toBe(false);
        expect(validateMediaEvent(media({ action: 'state' }))).toBe(false);
        expect(validateMediaEvent(media({ action: 'nope' }))).toBe(false);
    });
});

describe('playback ids', () => {
    const open = (over: Record<string, unknown> = {}) =>
        media({ action: 'open', provider: 'youtube', videoId: 'aqz-KE-bpKQ', ...over });

    it('lets an open name its playback, and an event say which one it is about', () => {
        expect(validateMediaCommand(open({ playbackId: 'p1-k3j9x0aa' }))).toBe(true);
        expect(validateMediaEvent(media({ action: 'closed', playbackId: 'p1-k3j9x0aa' }))).toBe(true);
        expect(isPlaybackId('p1-k3j9x0aa')).toBe(true);
    });

    /** A child or host from before playback ids does not stamp, and still has to work. */
    it('stays optional in both directions', () => {
        expect(validateMediaCommand(open())).toBe(true);
        expect(validateMediaEvent(media({ action: 'play' }))).toBe(true);
    });

    /** The host echoes it back, so it must not be a way to carry anything but a name. */
    it('rejects anything that is not a short url-safe token', () => {
        for (const playbackId of ['', 'a b', '<script>', 'x'.repeat(65), 7, null, {}]) {
            expect(validateMediaCommand(open({ playbackId }))).toBe(false);
            expect(validateMediaEvent(media({ action: 'play', playbackId }))).toBe(false);
        }
    });
});

/**
 * What a host that advertises the second inline capability also takes. A child sends none of
 * it to any other host; here it is only kept in shape, whoever sent it.
 */
describe('the inline surface for a video an activity drives', () => {
    const slot = { left: 10, top: 20, width: 400, height: 225 };
    const hole = { left: 380, top: 20, width: 30, height: 30 };
    const open = (over: Record<string, unknown> = {}) =>
        media({ action: 'open', playbackId: 'v1', provider: 'youtube', videoId: 'aqz-KE-bpKQ', ...over });
    const byUrl = (over: Record<string, unknown>) =>
        media({ action: 'open', playbackId: 'v1', url: 'https://example.org/', ...over });
    const place = (over: Record<string, unknown> = {}) => media({ action: 'place', playbackId: 'v1', ...over });
    const load = (over: Record<string, unknown> = {}) =>
        media({ action: 'load', playbackId: 'v1', videoId: 'aqz-KE-bpKQ', ...over });

    it('lets an open ask for a slot whether or not it is passive', () => {
        expect(validateMediaCommand(open({ slot }))).toBe(true);
        expect(validateMediaCommand(open({ slot, passive: false }))).toBe(true);
        expect(validateMediaCommand(open({ slot, passive: true }))).toBe(true);
    });

    /** The games load a video while its area is not displayed, and a sound-only question never shows it. */
    it('lets an open ask for it hidden, with no slot, for an element that has no box yet', () => {
        expect(validateMediaCommand(open({ hidden: true }))).toBe(true);
        // With a slot as well: where the player will be once it is shown.
        expect(validateMediaCommand(open({ hidden: true, slot }))).toBe(true);
        // Not hidden and no slot is the open there always was.
        expect(validateMediaCommand(open({ hidden: false }))).toBe(true);
    });

    it('rejects a hidden open that could not be placed later, or that is not what it says', () => {
        expect(validateMediaCommand(open({ hidden: true, playbackId: undefined }))).toBe(false);
        expect(validateMediaCommand(open({ hidden: true, slot: { ...slot, width: 0 } }))).toBe(false);
        expect(validateMediaCommand(byUrl({ hidden: true }))).toBe(false);
        for (const hidden of ['yes', 1, 0, null, {}]) {
            expect(validateMediaCommand(open({ hidden })), String(hidden)).toBe(false);
        }
    });

    it('lets an open ask for a bare picture', () => {
        expect(validateMediaCommand(open({ controls: false }))).toBe(true);
        expect(validateMediaCommand(open({ controls: true, slot }))).toBe(true);
        for (const controls of ['no', 0, null, {}]) {
            expect(validateMediaCommand(open({ controls })), String(controls)).toBe(false);
        }
    });

    /** Dailymotion plays some videos only in the player their address was written for. */
    it('lets an open name the player of a provider that has players', () => {
        const dailymotion = { provider: 'dailymotion', videoId: 'xc7eaxq', passive: true };

        expect(validateMediaCommand(open({ ...dailymotion, player: 'xtv3w' }))).toBe(true);
        expect(validateMediaCommand(open({ ...dailymotion, player: 'xtv3w', slot }))).toBe(true);
        for (const player of ['', 'ab', 'x'.repeat(17), '../x', 'x/y', 'xtv3w.html?video=x', 'xtv 3w', 7, null, {}]) {
            expect(validateMediaCommand(open({ ...dailymotion, player })), String(player)).toBe(false);
        }
    });

    it('rejects a player for a provider that has none, and beside a URL', () => {
        expect(validateMediaCommand(open({ player: 'xtv3w' }))).toBe(false);
        expect(validateMediaCommand(open({ provider: 'vimeo', videoId: '76979871', player: 'xtv3w' }))).toBe(false);
        expect(validateMediaCommand(byUrl({ player: 'xtv3w' }))).toBe(false);
    });

    /** Whatever a provider's ids look like, none is long: this crosses the port and goes into a URL. */
    it('rejects an id of any length, for every provider', () => {
        for (const provider of ['youtube', 'vimeo', 'dailymotion', 'mediateca-madrid']) {
            for (const fill of ['a', '1']) {
                expect(validateMediaCommand(open({ provider, videoId: fill.repeat(100) })), provider).toBe(false);
                expect(validateMediaCommand(open({ provider, videoId: fill.repeat(100000) })), provider).toBe(false);
            }
        }
    });

    it('takes a place that states everything about where the player is', () => {
        const clip = { left: 10, top: 40, width: 400, height: 205 };

        expect(validateMediaCommand(place({ slot }))).toBe(true);
        expect(validateMediaCommand(place({ slot, clip }))).toBe(true);
        expect(validateMediaCommand(place({ slot, holes: [] }))).toBe(true);
        expect(validateMediaCommand(place({ slot, holes: Array(8).fill(hole) }))).toBe(true);
        expect(validateMediaCommand(place({ slot, clip, holes: [hole], hidden: false, through: true }))).toBe(true);
    });

    it('takes a hidden place with or without a slot, and no other place without one', () => {
        expect(validateMediaCommand(place({ hidden: true }))).toBe(true);
        expect(validateMediaCommand(place({ hidden: true, slot }))).toBe(true);
        expect(validateMediaCommand(place({ hidden: true, through: true }))).toBe(true);
        expect(validateMediaCommand(place())).toBe(false);
        expect(validateMediaCommand(place({ hidden: false }))).toBe(false);
        expect(validateMediaCommand(place({ through: true }))).toBe(false);
        // A slot that is sent is checked, hidden or not.
        expect(validateMediaCommand(place({ hidden: true, slot: { ...slot, height: 0 } }))).toBe(false);
        expect(validateMediaCommand(place({ hidden: true, playbackId: undefined }))).toBe(false);
    });

    it.each([
        ['hidden that is not a boolean', { hidden: 'yes' }],
        ['hidden that is a number', { hidden: 1 }],
        ['through that is not a boolean', { through: 'no' }],
        ['through that is null', { through: null }],
        ['a clip that is null', { clip: null }],
        ['a clip with no area', { clip: { ...slot, width: 0 } }],
        ['a clip with no size', { clip: { left: 0, top: 0 } }],
        ['a clip that is not a rectangle', { clip: 'all' }],
        ['one hole that is not in a list', { holes: hole }],
        ['holes that are not a list', { holes: 'none' }],
        ['a list-like object of holes', { holes: { length: 1, 0: hole } }],
        ['a hole that is null', { holes: [null] }],
        ['a hole that is not finite', { holes: [hole, { ...hole, left: Infinity }] }],
        ['a hole with no area', { holes: [{ ...hole, height: 0.5 }] }],
        ['more holes than the limit', { holes: Array(9).fill(hole) }],
        ['a list of holes with nothing in it', { holes: new Array(2) }],
    ])('rejects a place with %s', (_label, bad) => {
        expect(validateMediaCommand(place({ slot, ...bad }))).toBe(false);
    });

    it('takes another video for the player that is already there', () => {
        expect(validateMediaCommand(load())).toBe(true);
        expect(validateMediaCommand(load({ start: 12.5 }))).toBe(true);
        expect(validateMediaCommand(load({ start: null }))).toBe(true);
        // The shape of an id of any registry provider: which one is mounted is the host's to check.
        expect(validateMediaCommand(load({ videoId: '76979871/0a1b2c3d4e' }))).toBe(true);
    });

    it.each([
        ['no playback', { playbackId: undefined }],
        ['a playback id that is not one', { playbackId: 'a b' }],
        ['no video', { videoId: undefined }],
        ['an empty id', { videoId: '' }],
        ['an id that is not a string', { videoId: 7 }],
        ['an id shaped to leave a template', { videoId: '../../evil' }],
        ['an id no provider has', { videoId: 'a b' }],
        ['an id of any length', { videoId: 'a'.repeat(100000) }],
        ['a negative start', { start: -1 }],
        ['a start that is not finite', { start: Infinity }],
        ['a start that is not a number', { start: '3' }],
    ])('rejects a load with %s', (_label, bad) => {
        expect(validateMediaCommand(load(bad))).toBe(false);
    });

    /** So that the content knows whether to fall back to what it showed before. */
    it('lets ready say the player is in the slot that was asked for', () => {
        expect(validateMediaEvent(media({ action: 'ready', inline: true }))).toBe(true);
        expect(validateMediaEvent(media({ action: 'ready', inline: false, duration: 90 }))).toBe(true);
        for (const inline of ['yes', 1, null, {}]) {
            expect(validateMediaEvent(media({ action: 'ready', inline })), String(inline)).toBe(false);
        }
    });
});
