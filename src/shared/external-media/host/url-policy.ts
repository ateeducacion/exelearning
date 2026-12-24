/**
 * The trusted side's decision about what the content may ask it to show.
 *
 * This is the security core of the host, so it is deliberately pure: it takes the host's
 * own location as a parameter rather than reading a global, and returns a verdict rather
 * than touching the DOM. Everything here is unit-testable without a browser.
 *
 * Two questions, one per shape of `open`:
 *
 *  - `mayShowProvider`: the content named a provider the registry knows, by id. The URL
 *    is the registry's, so the only question is whether this host shows that provider.
 *  - `resolveEmbedUrl`: the content named a URL. Whatever the registry recognises in it is
 *    rebuilt from the id, so nothing the author wrote in a query reaches the player;
 *    anything else is shown only by a host that opted into open mode, and only when it is
 *    structurally unable to share this page's cookies.
 *
 * Documents are not shown here at all. A PDF that belongs to the package, or lives
 * anywhere else, stays a link in the content: a viewer for author files on the trusted
 * page is a different thing from a video player and is not smuggled in as one.
 */
import { buildCanonicalEmbedUrl, getProvider as getProviderOf, parseExternalMedia } from '../providers/registry';
import { hostMatches, type ProviderDefinition } from '../providers/types';

export interface HostLocation {
    /** The trusted page's origin, e.g. `https://lms.example`. */
    origin: string;
    /** The trusted page's hostname, e.g. `lms.example`. */
    hostname: string;
}

export interface EmbedPolicy {
    /** Strict mode: only providers the registry knows, instead of the structural invariant. */
    strict?: boolean;
    /** Lowercased host allowlist, used only in strict mode. Absent means every registry provider. */
    allowlist?: readonly string[];
}

/** Lowercase and strip a single trailing dot: `host.` is the same vhost as `host`. */
export function normalizeHost(host: string): string {
    return (host || '').toLowerCase().replace(/\.$/, '');
}

/**
 * IP literals and loopback/local names. These are cross-origin to the host page yet
 * point at the machine or the internal network, so they are refused even though the
 * same-origin policy would isolate them.
 */
export function isIpOrLocalHost(host: string): boolean {
    if (!host) return true;
    if (host === 'localhost' || /\.localhost$/.test(host) || /\.local$/.test(host)) return true;
    if (host.startsWith('[') || host.includes(':')) return true; // IPv6, bracketed
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
    return false;
}

/**
 * Whether `host` equals, is a subdomain of, or is a superdomain of the host page's own
 * host. Such hosts may share its cookies, so they are refused. The dotted boundary stops
 * `evil-lms.example` matching `lms.example`.
 */
export function isRelatedToHost(host: string, hostPageHost: string): boolean {
    const a = normalizeHost(host);
    const b = normalizeHost(hostPageHost);
    if (!b) return false;
    return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/**
 * The structural invariant of open mode: https, cross-origin to the host page, not a
 * sub/superdomain of it, not an IP or local name, no userinfo.
 *
 * This is the only attacker-influenced gate in open mode, and it is what makes the
 * player frame's `allow-same-origin` safe: the embed keeps ITS OWN origin, which the
 * same-origin policy isolates from the host page.
 */
export function isCrossOriginHttps(url: URL, location: HostLocation): boolean {
    if (url.protocol !== 'https:') return false;
    if (url.username || url.password) return false;
    if (url.origin === location.origin) return false;
    const host = normalizeHost(url.hostname);
    if (isIpOrLocalHost(host)) return false;
    if (isRelatedToHost(host, location.hostname)) return false;
    return true;
}

/**
 * Whether this host shows a provider the registry knows.
 *
 * Open mode, or strict mode with no list of its own: every registry provider. With a
 * list, the provider must own one of the listed hosts — which is how an administrator
 * who removed a provider's hosts from the list switches that provider off.
 */
export function mayShowProvider(provider: ProviderDefinition, policy: EmbedPolicy = {}): boolean {
    if (!policy.strict || !policy.allowlist) return true;
    return policy.allowlist.some(listed =>
        provider.hosts.some(candidate => hostMatches(normalizeHost(listed), candidate)),
    );
}

/**
 * Decide whether a URL the content named may be shown, and as what.
 *
 * @param raw The ABSOLUTE URL the content named. Parsed with no base: a relative or
 *            scheme-relative value would otherwise inherit the host page's origin and
 *            pass as same-origin; here it throws and is refused.
 * @returns the URL to load, or null.
 */
export function resolveEmbedUrl(raw: string, location: HostLocation, policy: EmbedPolicy = {}): string | null {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return null;
    }
    if (url.username || url.password) return null;

    const resource = parseExternalMedia(url.href);
    if (resource) {
        const provider = getProviderOf(resource.provider);
        if (!provider || !mayShowProvider(provider, policy)) return null;
        return buildCanonicalEmbedUrl(resource.provider, resource.resourceId, resource.player);
    }

    if (policy.strict) return null;
    return isCrossOriginHttps(url, location) ? url.href : null;
}
