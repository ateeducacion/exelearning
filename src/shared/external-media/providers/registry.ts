/**
 * The single declarative registry of external-media providers.
 *
 * Every id pattern is anchored and bounded, and `buildCanonicalEmbedUrl` re-checks the id
 * before templating it, so a value that could carry a path, query or fragment out of the
 * template can never reach a live URL. The parse side is separate from the build side
 * on purpose: the child reports `{provider, resourceId}` and the trusted host rebuilds
 * the URL, so an author-supplied URL never crosses the boundary for a known provider.
 */
import { hostMatches, type ProviderDefinition, type ProviderResource } from './types';

/** YouTube ids are 11 url-safe chars; the canonical target is the no-cookie host. */
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/**
 * Eleven such chars where an address has its id, and not one: a playlist, or whatever a
 * channel is showing live. Which one is in the query, and a rebuilt address has no query.
 *
 * Only an address is read this way. The id pattern still takes both words, so a document
 * built before this, which asks for them by id, is answered as it was.
 */
const YOUTUBE_NOT_A_VIDEO = /^(?:videoseries|live_stream)$/;

const youtube: ProviderDefinition = {
    id: 'youtube',
    hosts: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'],
    resourceIdPattern: YOUTUBE_ID,
    parse(url) {
        const host = url.hostname.toLowerCase().replace(/\.$/, '');
        let id = '';
        if (hostMatches(host, 'youtu.be')) {
            id = url.pathname.split('/').filter(Boolean)[0] ?? '';
        } else {
            id = url.searchParams.get('v') ?? url.pathname.match(/^\/(?:embed|v|shorts)\/([^/?#]+)/)?.[1] ?? '';
        }
        return YOUTUBE_ID.test(id) && !YOUTUBE_NOT_A_VIDEO.test(id) ? { provider: 'youtube', resourceId: id } : null;
    },
    buildCanonicalEmbedUrl(resourceId) {
        return YOUTUBE_ID.test(resourceId) ? `https://www.youtube-nocookie.com/embed/${resourceId}` : null;
    },
    buildWatchUrl(resourceId) {
        return YOUTUBE_ID.test(resourceId) ? `https://www.youtube.com/watch?v=${resourceId}` : null;
    },
};

/**
 * A number, and for an unlisted video the hash Vimeo will not play it without, written the
 * way Vimeo's own link writes it: `76979871/0a1b2c3d4e`.
 */
const VIMEO_ID = /^[0-9]{6,12}(?:\/[0-9a-f]{6,16})?$/;

const vimeo: ProviderDefinition = {
    id: 'vimeo',
    hosts: ['vimeo.com'],
    resourceIdPattern: VIMEO_ID,
    parse(url) {
        const [id = '', inPath = ''] = url.pathname
            .replace(/^\/video\//, '/')
            .split('/')
            .filter(Boolean);
        const withHash = `${id}/${url.searchParams.get('h') ?? inPath}`;
        const resourceId = VIMEO_ID.test(withHash) ? withHash : id;
        return VIMEO_ID.test(resourceId) ? { provider: 'vimeo', resourceId } : null;
    },
    buildCanonicalEmbedUrl(resourceId) {
        if (!VIMEO_ID.test(resourceId)) return null;
        const [id, hash] = resourceId.split('/');
        return `https://player.vimeo.com/video/${id}${hash ? `?h=${hash}` : ''}`;
    },
    buildWatchUrl(resourceId) {
        return VIMEO_ID.test(resourceId) ? `https://vimeo.com/${resourceId}` : null;
    },
};

const DAILYMOTION_ID = /^[A-Za-z0-9]{5,32}$/;

/**
 * The player a publisher configured, which the address of an embed names:
 * `geo.dailymotion.com/player/{player}.html?video={id}`. Some videos play in no other.
 *
 * It does not travel inside the id, as Vimeo's hash does. The hash is part of what the video
 * is called everywhere, its own page included; a player is not, and a host from before
 * players would refuse an id with one in it.
 */
const DAILYMOTION_PLAYER = /^[A-Za-z0-9]{3,16}$/;

const dailymotion: ProviderDefinition = {
    id: 'dailymotion',
    hosts: ['dailymotion.com', 'dai.ly'],
    resourceIdPattern: DAILYMOTION_ID,
    playerPattern: DAILYMOTION_PLAYER,
    parse(url) {
        const path = url.pathname;
        // With a player of the publisher's, or the provider's own: `/player.html?video={id}`.
        const geo = path.match(/^\/player(?:\/([A-Za-z0-9]+))?\.html$/);
        const id = geo
            ? url.searchParams.get('video')
            : // The short host has the id as its whole path.
              path.match(
                  hostMatches(url.hostname, 'dai.ly')
                      ? /^\/([A-Za-z0-9]+)\/?$/
                      : /^\/(?:embed\/)?video\/([A-Za-z0-9]+)/,
              )?.[1];
        if (!id || !DAILYMOTION_ID.test(id)) return null;
        const player = geo?.[1];
        // A player that is not one is dropped, and the video kept, as a Vimeo hash is.
        return player && DAILYMOTION_PLAYER.test(player)
            ? { provider: 'dailymotion', resourceId: id, player }
            : { provider: 'dailymotion', resourceId: id };
    },
    buildCanonicalEmbedUrl(resourceId, player) {
        if (!DAILYMOTION_ID.test(resourceId)) return null;
        if (player === undefined) return `https://www.dailymotion.com/embed/video/${resourceId}`;
        return DAILYMOTION_PLAYER.test(player)
            ? `https://geo.dailymotion.com/player/${player}.html?video=${resourceId}`
            : null;
    },
    buildWatchUrl(resourceId) {
        return DAILYMOTION_ID.test(resourceId) ? `https://www.dailymotion.com/video/${resourceId}` : null;
    },
};

const MEDIATECA_ID = /^[A-Za-z0-9]{8,32}$/;

/** Madrid's regional media library. The host shows it and does not drive it. */
const mediatecaMadrid: ProviderDefinition = {
    id: 'mediateca-madrid',
    hosts: ['mediateca.educa.madrid.org'],
    resourceIdPattern: MEDIATECA_ID,
    parse(url) {
        const id = url.pathname.match(/^\/video\/([A-Za-z0-9]+)(?:\/fs)?\/?$/)?.[1] ?? '';
        return MEDIATECA_ID.test(id) ? { provider: 'mediateca-madrid', resourceId: id } : null;
    },
    buildCanonicalEmbedUrl(resourceId) {
        return MEDIATECA_ID.test(resourceId) ? `https://mediateca.educa.madrid.org/video/${resourceId}/fs` : null;
    },
    buildWatchUrl(resourceId) {
        return MEDIATECA_ID.test(resourceId) ? `https://mediateca.educa.madrid.org/video/${resourceId}` : null;
    },
};

export const PROVIDERS: readonly ProviderDefinition[] = [youtube, vimeo, dailymotion, mediatecaMadrid];

const BY_ID = new Map(PROVIDERS.map(provider => [provider.id, provider]));

export function getProvider(id: string): ProviderDefinition | null {
    return BY_ID.get(id) ?? null;
}

/** The provider owning this URL's host, or null. Host match only — no id checking. */
export function findProviderForUrl(url: URL): ProviderDefinition | null {
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    return PROVIDERS.find(provider => provider.hosts.some(candidate => hostMatches(host, candidate))) ?? null;
}

/**
 * Normalise any supported provider URL into `{provider, resourceId}`.
 * Rejects anything that is not plain https without credentials before matching, so a
 * `javascript:` value or `https://evil@youtube.com/…` never reaches a provider parser.
 */
export function parseExternalMedia(input: string): ProviderResource | null {
    let url: URL;
    try {
        url = new URL(input);
    } catch {
        return null;
    }
    if (url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;

    return findProviderForUrl(url)?.parse(url) ?? null;
}

/** Rebuild a provider's canonical embed URL from a bare id, and the player an address named. */
export function buildCanonicalEmbedUrl(providerId: string, resourceId: string, player?: string): string | null {
    return getProvider(providerId)?.buildCanonicalEmbedUrl(resourceId, player) ?? null;
}
