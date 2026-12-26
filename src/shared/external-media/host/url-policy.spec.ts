import { describe, expect, it } from 'bun:test';
import { getProvider } from '../providers/registry';
import {
    isCrossOriginHttps,
    isIpOrLocalHost,
    isRelatedToHost,
    mayShowProvider,
    normalizeHost,
    resolveEmbedUrl,
    type HostLocation,
} from './url-policy';

const LMS: HostLocation = { origin: 'https://lms.example', hostname: 'lms.example' };
const check = (raw: string, policy = {}) => resolveEmbedUrl(raw, LMS, policy);

describe('normalizeHost', () => {
    it('lowercases and strips the FQDN-root dot', () => {
        expect(normalizeHost('LMS.Example.')).toBe('lms.example');
        expect(normalizeHost('')).toBe('');
    });
});

describe('isIpOrLocalHost', () => {
    it('refuses IP literals and local names', () => {
        for (const host of ['127.0.0.1', '10.0.0.1', '[::1]', 'localhost', 'dev.localhost', 'box.local', '']) {
            expect(isIpOrLocalHost(host), host).toBe(true);
        }
    });

    it('allows an ordinary public host', () => {
        expect(isIpOrLocalHost('www.youtube.com')).toBe(false);
    });
});

describe('isRelatedToHost', () => {
    it('matches the host, its subdomains and its superdomains', () => {
        expect(isRelatedToHost('lms.example', 'lms.example')).toBe(true);
        expect(isRelatedToHost('files.lms.example', 'lms.example')).toBe(true);
        expect(isRelatedToHost('example', 'lms.example')).toBe(true);
    });

    /** The dotted boundary is what stops a look-alike prefix matching. */
    it('does not match a look-alike prefix', () => {
        expect(isRelatedToHost('evil-lms.example', 'lms.example')).toBe(false);
    });

    it('is false when the host page has no hostname', () => {
        expect(isRelatedToHost('anything.example', '')).toBe(false);
    });
});

describe('isCrossOriginHttps', () => {
    const cross = (raw: string) => isCrossOriginHttps(new URL(raw), LMS);

    it('accepts a public https host that is unrelated to the host page', () => {
        expect(cross('https://www.youtube-nocookie.com/embed/x')).toBe(true);
    });

    it('refuses http, userinfo, same origin, related hosts, IPs and local names', () => {
        expect(cross('http://www.youtube.com/embed/x')).toBe(false);
        expect(cross('https://evil.example@www.youtube.com/embed/x')).toBe(false);
        expect(cross('https://lms.example/x')).toBe(false);
        expect(cross('https://files.lms.example/x')).toBe(false);
        expect(cross('https://127.0.0.1/x')).toBe(false);
        expect(cross('https://box.local/x')).toBe(false);
        expect(cross('https://lms.example./x')).toBe(false);
    });
});

describe('resolveEmbedUrl — open mode', () => {
    it('shows a cross-origin https embed verbatim', () => {
        expect(check('https://example.com/player?x=1')).toBe('https://example.com/player?x=1');
    });

    /**
     * Whatever the registry recognises is rebuilt from its id in EVERY mode, so nothing an
     * author wrote in the query string reaches a provider's player.
     */
    it('rebuilds a provider the registry knows from its id, dropping the rest', () => {
        expect(check('https://www.youtube.com/embed/aqz-KE-bpKQ?autoplay=1&origin=https://evil.example')).toBe(
            'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ',
        );
    });

    /**
     * The named URL is parsed with NO base. A relative value would otherwise inherit the
     * host page's origin and pass as same-origin.
     */
    it('refuses a relative or scheme-relative value rather than resolving it', () => {
        expect(check('/evil.html')).toBeNull();
        expect(check('//evil.example/x')).toBeNull();
        expect(check('not a url')).toBeNull();
    });

    it('refuses userinfo smuggling a trusted-looking host', () => {
        expect(check('https://evil.example@www.youtube.com/embed/x')).toBeNull();
    });

    it('refuses the host page own origin and anything related to it', () => {
        expect(check('https://lms.example/secret')).toBeNull();
        expect(check('https://files.lms.example/secret')).toBeNull();
    });

    /**
     * A file of the package is on the host's own origin, and the trusted page does not
     * frame author files: a document stays a link in the content.
     */
    it("refuses a document on the host's own origin, a package file included", () => {
        expect(check('https://lms.example/pluginfile/1/mod/a1b2c3d4e5f6a7b8/handout.pdf')).toBeNull();
    });

    it('refuses anything that is not https, or sits on a local or numeric host', () => {
        expect(check('http://example.com/player')).toBeNull();
        expect(check('https://127.0.0.1/handout.pdf')).toBeNull();
        expect(check('javascript:alert(1)')).toBeNull();
    });
});

describe('resolveEmbedUrl — strict mode', () => {
    const strict = { strict: true, allowlist: ['www.youtube.com', 'player.vimeo.com', 'evil.example'] };

    it('rebuilds the canonical URL for an allowlisted provider', () => {
        expect(check('https://www.youtube.com/embed/aqz-KE-bpKQ', strict)).toBe(
            'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ',
        );
        expect(check('https://player.vimeo.com/video/76979871', strict)).toBe(
            'https://player.vimeo.com/video/76979871',
        );
    });

    it('refuses a host that is not a known provider, listed or not', () => {
        expect(check('https://example.com/player', strict)).toBeNull();
        expect(check('https://evil.example/player', strict)).toBeNull();
    });

    it('refuses a provider none of whose hosts is listed', () => {
        expect(check('https://www.dailymotion.com/embed/video/x8abc12', strict)).toBeNull();
    });

    /** Some Dailymotion videos play in no other player than the one their address names. */
    it('rebuilds a Dailymotion address with the player it named, and nothing else of its query', () => {
        const geo = 'https://geo.dailymotion.com/player/xtv3w.html?video=xc7eaxq';

        expect(check(geo, { strict: true })).toBe(geo);
        expect(check(`${geo}&mute=0&startTime=30`, { strict: true })).toBe(geo);
        expect(check(geo)).toBe(geo);
        // Any host of the provider on the list switches the provider on.
        for (const listed of ['geo.dailymotion.com', 'www.dailymotion.com', 'dai.ly']) {
            expect(check(geo, { strict: true, allowlist: [listed] }), listed).toBe(geo);
        }
        expect(check(geo, strict)).toBeNull();
        expect(check('https://geo.dailymotion.com/player.html?video=xc7eaxq', { strict: true })).toBe(
            'https://www.dailymotion.com/embed/video/xc7eaxq',
        );
        expect(check('https://dai.ly/xc7eaxq', { strict: true })).toBe(
            'https://www.dailymotion.com/embed/video/xc7eaxq',
        );
    });

    /** Not a video the registry can rebuild: an address like any other, which strict mode does not show. */
    it('treats a YouTube playlist as an address it does not know', () => {
        const playlist = 'https://www.youtube.com/embed/videoseries?list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG';

        expect(check(playlist, { strict: true })).toBeNull();
        expect(check(playlist, strict)).toBeNull();
        expect(check(playlist)).toBe(playlist);
    });

    it('refuses a provider whose id does not parse', () => {
        expect(check('https://www.youtube.com/embed/tooshort', strict)).toBeNull();
    });

    it('refuses non-https even when allowlisted', () => {
        expect(check('http://www.youtube.com/embed/aqz-KE-bpKQ', strict)).toBeNull();
    });

    /**
     * Strict mode WITHOUT an allowlist means "the maintained providers", which is what the
     * registry already is — not "nothing". An embedder that asks for strict and supplies no
     * list is asking for the maintained set; making that block everything turns an omitted
     * argument into a silent, total failure of video playback.
     */
    it('falls back to the maintained providers when strict mode gets no allowlist', () => {
        const noList = { strict: true };

        expect(check('https://www.youtube.com/embed/aqz-KE-bpKQ', noList)).toBe(
            'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ',
        );
        // The fallback is the registry, not "anything": an unknown host is still refused.
        expect(check('https://example.com/player', noList)).toBeNull();
    });

    /**
     * An EXPLICITLY empty list is a decision, not an omission, and must keep meaning
     * "show nothing".
     */
    it('honours an explicitly empty allowlist as "allow nothing"', () => {
        expect(check('https://www.youtube.com/embed/aqz-KE-bpKQ', { strict: true, allowlist: [] })).toBeNull();
    });
});

describe('mayShowProvider', () => {
    const youtube = getProvider('youtube') as NonNullable<ReturnType<typeof getProvider>>;
    const dailymotion = getProvider('dailymotion') as NonNullable<ReturnType<typeof getProvider>>;

    it('shows every registry provider in open mode, and in strict mode with no list', () => {
        expect(mayShowProvider(youtube)).toBe(true);
        expect(mayShowProvider(youtube, { allowlist: [] })).toBe(true);
        expect(mayShowProvider(dailymotion, { strict: true })).toBe(true);
    });

    /** How an administrator switches one provider off: by taking its hosts off the list. */
    it('shows, in strict mode with a list, only a provider that owns a listed host', () => {
        const policy = { strict: true, allowlist: ['WWW.YouTube-NoCookie.com', 'player.vimeo.com'] };

        expect(mayShowProvider(youtube, policy)).toBe(true);
        expect(mayShowProvider(dailymotion, policy)).toBe(false);
        expect(mayShowProvider(youtube, { strict: true, allowlist: [] })).toBe(false);
        // A look-alike on the list is nobody's host.
        expect(mayShowProvider(youtube, { strict: true, allowlist: ['youtube.com.evil.example'] })).toBe(false);
    });
});
