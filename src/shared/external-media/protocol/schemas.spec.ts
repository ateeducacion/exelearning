import { describe, expect, it } from 'bun:test';
import { isPlaybackId, MAX_URL_LENGTH, validateMediaCommand, validateMediaEvent } from './schemas';

const media = (over: Record<string, unknown>) => ({ type: 'exe-media', v: 1, ...over });

describe('media commands', () => {
    it('accepts each command with its required payload', () => {
        expect(validateMediaCommand(media({ action: 'play' }))).toBe(true);
        expect(validateMediaCommand(media({ action: 'seek', t: 12.5 }))).toBe(true);
        expect(validateMediaCommand(media({ action: 'open', provider: 'youtube', videoId: 'aqz-KE-bpKQ' }))).toBe(true);
    });

    it('accepts finite viewport slots only for identified passive providers', () => {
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
        expect(validateMediaCommand(media({ ...open, passive: false }))).toBe(false);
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
