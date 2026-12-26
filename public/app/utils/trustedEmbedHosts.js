/**
 * Hosts whose cross-origin iframe plays inline in the filtered preview: it keeps its own
 * origin, so the same-origin policy isolates it from the editor.
 *
 * These are the hosts of the shared external-media registry
 * (`src/shared/external-media/providers/registry.ts`), which the editor's own modules
 * cannot import because they are also served unbundled. The test next to this file holds
 * the two lists equal. The match is by host, exact or dotted suffix, on the parsed URL, so
 * look-alikes such as `youtube.com.evil.com` or `evil-vimeo.com` are rejected.
 *
 * The isolated preview does not consult it: there the shared family decides what is shown
 * (`preview/previewExternalMedia.js`).
 */

export const TRUSTED_EMBED_HOSTS = [
    'youtube.com',
    'youtube-nocookie.com',
    'youtu.be',
    'vimeo.com',
    'dailymotion.com',
    'dai.ly',
    // Regional education media library. Trusted as a whole host, not just its
    // `/video/` paths, because the same library serves the `/documentos/` embeds
    // authors put next to their videos.
    'mediateca.educa.madrid.org',
];

/** True when the URL's hostname is a trusted embed-provider host. */
export function isTrustedEmbedUrl(url) {
    if (typeof url !== 'string' || !url.trim()) return false;
    let parsed;
    try {
        parsed = new URL(url, 'https://placeholder.invalid');
    } catch {
        return false;
    }
    // Reject credentials in the authority, e.g. https://evil.com@youtube.com/: they read
    // as the provider while the request goes elsewhere.
    if (parsed.username || parsed.password) return false;
    const hostname = parsed.hostname.toLowerCase();
    return TRUSTED_EMBED_HOSTS.some(host => hostname === host || hostname.endsWith(`.${host}`));
}
