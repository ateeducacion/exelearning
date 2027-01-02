import { describe, expect, it } from 'bun:test';
import { getDialect } from '../media/provider-dialects';
import { PROVIDERS, findProviderForUrl, getProvider, parseExternalMedia, buildCanonicalEmbedUrl } from './registry';
import { PLAYER_REFERRER_POLICY, PLAYER_SANDBOX } from './types';

describe('provider registry', () => {
    it('is keyed by id, with no duplicates', () => {
        const ids = PROVIDERS.map(p => p.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids).toContain('youtube');
        expect(ids).toContain('mediateca-madrid');
    });

    it('resolves a provider from a URL host', () => {
        expect(findProviderForUrl(new URL('https://www.youtube.com/watch?v=aqz-KE-bpKQ'))?.id).toBe('youtube');
        expect(findProviderForUrl(new URL('https://youtu.be/aqz-KE-bpKQ'))?.id).toBe('youtube');
        expect(findProviderForUrl(new URL('https://player.vimeo.com/video/76979871'))?.id).toBe('vimeo');
        expect(findProviderForUrl(new URL('https://mediateca.educa.madrid.org/video/abcd1234'))?.id).toBe(
            'mediateca-madrid',
        );
    });

    /** Host matching is exact or a dotted-suffix, so look-alikes cannot slip through. */
    it('rejects look-alike hosts', () => {
        expect(findProviderForUrl(new URL('https://youtube.com.evil.example/watch?v=x'))).toBeNull();
        expect(findProviderForUrl(new URL('https://evil-vimeo.com/video/1'))).toBeNull();
        expect(findProviderForUrl(new URL('https://notyoutube.com/embed/aqz-KE-bpKQ'))).toBeNull();
    });

    it('extracts the resource id from every URL shape a provider publishes', () => {
        expect(parseExternalMedia('https://www.youtube.com/watch?v=aqz-KE-bpKQ')?.resourceId).toBe('aqz-KE-bpKQ');
        expect(parseExternalMedia('https://youtu.be/aqz-KE-bpKQ')?.resourceId).toBe('aqz-KE-bpKQ');
        expect(parseExternalMedia('https://www.youtube.com/embed/aqz-KE-bpKQ')?.resourceId).toBe('aqz-KE-bpKQ');
        expect(parseExternalMedia('https://vimeo.com/76979871')?.resourceId).toBe('76979871');
        expect(parseExternalMedia('https://player.vimeo.com/video/76979871')?.resourceId).toBe('76979871');
    });

    it('rebuilds the canonical, privacy-friendly URL from a bare id', () => {
        expect(buildCanonicalEmbedUrl('youtube', 'aqz-KE-bpKQ')).toBe(
            'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ',
        );
        expect(buildCanonicalEmbedUrl('vimeo', '76979871')).toBe('https://player.vimeo.com/video/76979871');
        expect(buildCanonicalEmbedUrl('dailymotion', 'x8abc12')).toBe(
            'https://www.dailymotion.com/embed/video/x8abc12',
        );
        expect(buildCanonicalEmbedUrl('mediateca-madrid', 'abcd1234')).toBe(
            'https://mediateca.educa.madrid.org/video/abcd1234/fs',
        );
    });

    /**
     * The id is templated straight into a URL, so anything that could carry a path,
     * query or fragment out of the template must be refused.
     */
    it('refuses an id that could escape the template', () => {
        expect(buildCanonicalEmbedUrl('youtube', '../../evil')).toBeNull();
        expect(buildCanonicalEmbedUrl('youtube', 'abc/def')).toBeNull();
        expect(buildCanonicalEmbedUrl('youtube', 'abc?x=1')).toBeNull();
        expect(buildCanonicalEmbedUrl('youtube', 'abc#frag')).toBeNull();
        expect(buildCanonicalEmbedUrl('vimeo', 'notanumber')).toBeNull();
        expect(buildCanonicalEmbedUrl('vimeo', '')).toBeNull();
    });

    it('refuses an unknown provider', () => {
        expect(buildCanonicalEmbedUrl('nope', 'x')).toBeNull();
        expect(getProvider('nope')).toBeNull();
    });

    /** A host that merely looks like a provider's is nobody's: the match is exact or by dotted suffix. */
    it('takes no look-alike host for a provider', () => {
        expect(parseExternalMedia('https://youtube.com.evil.example/watch?v=aqz-KE-bpKQ')).toBeNull();
        expect(parseExternalMedia('https://evil.example/embed/aqz-KE-bpKQ')).toBeNull();
        expect(parseExternalMedia('https://notvimeo.com/76979871')).toBeNull();
        expect(parseExternalMedia('https://www.youtube.com./watch?v=aqz-KE-bpKQ')?.resourceId).toBe('aqz-KE-bpKQ');
    });

    it('rejects non-https and credentialled URLs outright', () => {
        expect(parseExternalMedia('http://www.youtube.com/watch?v=aqz-KE-bpKQ')).toBeNull();
        expect(parseExternalMedia('https://evil@www.youtube.com/watch?v=aqz-KE-bpKQ')).toBeNull();
        expect(parseExternalMedia('javascript:alert(1)')).toBeNull();
        expect(parseExternalMedia('not a url')).toBeNull();
    });

    it('frames every player without the means to take the tab away, and with the origin as its only referrer', () => {
        expect(PLAYER_SANDBOX).toContain('allow-scripts');
        expect(PLAYER_SANDBOX).not.toContain('allow-top-navigation');
        expect(PLAYER_SANDBOX).not.toContain('allow-modals');
        expect(PLAYER_REFERRER_POLICY).toBe('strict-origin-when-cross-origin');
    });

    /** The providers the host can drive are the ones it has a dialect for; the rest it only shows. */
    it('can drive YouTube and Vimeo, and no other', () => {
        expect(PROVIDERS.filter(provider => getDialect(provider.id)).map(provider => provider.id)).toEqual([
            'youtube',
            'vimeo',
        ]);
    });

    /** What a learner is sent to when the video cannot be shown where they are. */
    it('keeps the hash an unlisted Vimeo video cannot be played without', () => {
        const unlisted = '76979871/0a1b2c3d4e';

        expect(parseExternalMedia('https://vimeo.com/76979871/0a1b2c3d4e')?.resourceId).toBe(unlisted);
        expect(parseExternalMedia('https://player.vimeo.com/video/76979871?h=0a1b2c3d4e')?.resourceId).toBe(unlisted);
        expect(buildCanonicalEmbedUrl('vimeo', unlisted)).toBe('https://player.vimeo.com/video/76979871?h=0a1b2c3d4e');
        expect(getProvider('vimeo')?.buildWatchUrl(unlisted)).toBe('https://vimeo.com/76979871/0a1b2c3d4e');
    });

    it('drops a Vimeo hash that is not one, and refuses it in an id', () => {
        expect(parseExternalMedia('https://player.vimeo.com/video/76979871?h=../../x')?.resourceId).toBe('76979871');
        expect(parseExternalMedia('https://vimeo.com/76979871/likes')?.resourceId).toBe('76979871');
        expect(buildCanonicalEmbedUrl('vimeo', '76979871/../x')).toBeNull();
        expect(buildCanonicalEmbedUrl('vimeo', '76979871/0a1b2c3d4e&autoplay=1')).toBeNull();
    });

    /**
     * Dailymotion serves some videos only in the player their address was written for. That
     * player is kept, apart from the video id: the provider's own page takes the id alone.
     */
    it('reads every address Dailymotion publishes for a video, and the player where one is named', () => {
        const video = { provider: 'dailymotion', resourceId: 'xc7eaxq' };

        expect(parseExternalMedia('https://geo.dailymotion.com/player/xtv3w.html?video=xc7eaxq')).toStrictEqual({
            ...video,
            player: 'xtv3w',
        });
        expect(parseExternalMedia('https://geo.dailymotion.com/player.html?video=xc7eaxq')).toStrictEqual(video);
        expect(parseExternalMedia('https://dai.ly/xc7eaxq')).toStrictEqual(video);
        expect(parseExternalMedia('https://www.dailymotion.com/embed/video/xc7eaxq?autoplay=1')).toStrictEqual(video);
        expect(parseExternalMedia('https://www.dailymotion.com/video/xc7eaxq')).toStrictEqual(video);
    });

    it('builds the Dailymotion address with the player that was named, and as before without one', () => {
        expect(buildCanonicalEmbedUrl('dailymotion', 'xc7eaxq', 'xtv3w')).toBe(
            'https://geo.dailymotion.com/player/xtv3w.html?video=xc7eaxq',
        );
        expect(buildCanonicalEmbedUrl('dailymotion', 'xc7eaxq')).toBe(
            'https://www.dailymotion.com/embed/video/xc7eaxq',
        );
        expect(getProvider('dailymotion')?.buildWatchUrl('xc7eaxq')).toBe('https://www.dailymotion.com/video/xc7eaxq');
        // A provider with no players builds what it always built.
        expect(buildCanonicalEmbedUrl('youtube', 'aqz-KE-bpKQ', 'xtv3w')).toBe(
            'https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ',
        );
    });

    it('refuses a player id that could escape the template, and drops one that an address spells wrongly', () => {
        for (const player of ['', 'ab', 'x'.repeat(17), '../x', 'x/y', 'x?y=1', 'x#y', 'xtv3w.html?video=other']) {
            expect(buildCanonicalEmbedUrl('dailymotion', 'xc7eaxq', player), player).toBeNull();
            expect(getProvider('dailymotion')?.playerPattern?.test(player), player).toBe(false);
        }
        expect(getProvider('dailymotion')?.playerPattern?.test('xtv3w')).toBe(true);
        expect(parseExternalMedia('https://geo.dailymotion.com/player/ab.html?video=xc7eaxq')).toStrictEqual({
            provider: 'dailymotion',
            resourceId: 'xc7eaxq',
        });
    });

    it('takes no Dailymotion address for a video without a well-formed id', () => {
        expect(parseExternalMedia('https://geo.dailymotion.com/player/xtv3w.html')).toBeNull();
        expect(parseExternalMedia('https://geo.dailymotion.com/player/xtv3w.html?video=../x')).toBeNull();
        expect(parseExternalMedia('https://geo.dailymotion.com/player/../x.html?video=xc7eaxq')).toBeNull();
        expect(parseExternalMedia('https://dai.ly/')).toBeNull();
        expect(parseExternalMedia('https://dai.ly/video/xc7eaxq')).toBeNull();
        // Only the short host has the id as its whole path.
        expect(parseExternalMedia('https://www.dailymotion.com/signin')).toBeNull();
    });

    /** An id crosses the port and goes into a URL: whatever its alphabet, it is never long. */
    it('bounds the id of every provider, and the player id', () => {
        for (const provider of PROVIDERS) {
            for (const fill of ['a', '1']) {
                expect(provider.resourceIdPattern.test(fill.repeat(100)), provider.id).toBe(false);
                expect(provider.buildCanonicalEmbedUrl(fill.repeat(100)), provider.id).toBeNull();
                expect(provider.playerPattern?.test(fill.repeat(100)) ?? false, provider.id).toBe(false);
            }
        }
        expect(parseExternalMedia(`https://dai.ly/${'a'.repeat(100)}`)).toBeNull();
        expect(parseExternalMedia(`https://mediateca.educa.madrid.org/video/${'a'.repeat(100)}`)).toBeNull();
        // The ids in use are well inside the bounds.
        expect(parseExternalMedia('https://mediateca.educa.madrid.org/video/ywxnnec399bb1seu')?.resourceId).toBe(
            'ywxnnec399bb1seu',
        );
    });

    /**
     * Both words are eleven characters of the id alphabet, in the place an id has. The
     * playlist or the channel is in the query, which a rebuilt address would drop.
     */
    it('does not take a YouTube playlist or live stream address for a video', () => {
        expect(
            parseExternalMedia('https://www.youtube.com/embed/videoseries?list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG'),
        ).toBeNull();
        expect(parseExternalMedia('https://www.youtube-nocookie.com/embed/videoseries')).toBeNull();
        expect(
            parseExternalMedia('https://www.youtube.com/embed/live_stream?channel=UC4R8DWoMoI7CAwX8_LjQHig'),
        ).toBeNull();
        expect(parseExternalMedia('https://www.youtube.com/watch?v=live_stream')).toBeNull();
    });

    it("builds the provider's own page for a resource, and refuses a malformed id", () => {
        expect(getProvider('youtube')?.buildWatchUrl('aqz-KE-bpKQ')).toBe(
            'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
        );
        expect(getProvider('vimeo')?.buildWatchUrl('76979871')).toBe('https://vimeo.com/76979871');
        expect(getProvider('dailymotion')?.buildWatchUrl('x8abc12')).toBe('https://www.dailymotion.com/video/x8abc12');
        expect(getProvider('mediateca-madrid')?.buildWatchUrl('abcd1234')).toBe(
            'https://mediateca.educa.madrid.org/video/abcd1234',
        );
        for (const provider of PROVIDERS) expect(provider.buildWatchUrl('../x'), provider.id).toBeNull();
    });
});
