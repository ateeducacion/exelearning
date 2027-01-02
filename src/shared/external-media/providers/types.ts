/**
 * The shape every external-media provider is described by.
 *
 * Which hosts belong to a provider, what an id looks like, what the canonical embed URL
 * is and where the provider's own page for a resource lives: one definition, compiled
 * into both artifacts, so the content and every host that vendors them agree.
 */

export interface ProviderResource {
    provider: string;
    resourceId: string;
    /**
     * The player the address named, for a provider that plays a video in a player of the
     * publisher's own configuration. Apart from the id: the provider's page for the video
     * takes the id alone, and a host from before players knows no other shape of id.
     */
    player?: string;
}

export interface ProviderDefinition {
    id: string;
    /** Exact host, or a dotted-suffix match (`vimeo.com` matches `player.vimeo.com`). */
    hosts: readonly string[];
    /** The exact shape of an id, anchored and bounded. Anything else must never reach a template. */
    resourceIdPattern: RegExp;
    /** The exact shape of a player id, where an address of this provider can name one. */
    playerPattern?: RegExp;
    /** Extract the resource id from any URL shape this provider publishes. */
    parse(url: URL): ProviderResource | null;
    /**
     * Rebuild the canonical embed URL from a bare id, in the player that was named where the
     * provider has players. Null if the id is not valid, or the player id is not.
     */
    buildCanonicalEmbedUrl(resourceId: string, player?: string): string | null;
    /**
     * The provider's own page for the resource: what a learner is offered when the video
     * cannot be shown where they are. Null if the id is not valid.
     */
    buildWatchUrl(resourceId: string): string | null;
}

/**
 * Sandbox applied to a player the host shows. `allow-same-origin` here is the PROVIDER's own
 * origin, isolated from the host page by the same-origin policy; it re-grants nothing.
 * `allow-top-navigation` and `allow-modals` are deliberately absent so a hostile embed
 * can neither redirect the host tab nor spam dialogs. A tab the player opens (its own
 * "watch on…" link) leaves this sandbox: a provider's page refuses to load inside one.
 */
export const PLAYER_SANDBOX =
    'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms allow-presentation';

export const PLAYER_ALLOW = 'autoplay; encrypted-media; fullscreen; picture-in-picture; clipboard-write';

export const PLAYER_REFERRER_POLICY = 'strict-origin-when-cross-origin';

/** Whether `host` is `candidate` or a subdomain of it — never a look-alike suffix. */
export function hostMatches(host: string, candidate: string): boolean {
    const normalised = host.toLowerCase().replace(/\.$/, '');
    return normalised === candidate || normalised.endsWith(`.${candidate}`);
}
