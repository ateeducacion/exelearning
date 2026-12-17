/**
 * What the in-content runtime is allowed to conclude about where it is running.
 *
 * Every check here takes the window it is asked about rather than reading the global,
 * because the same code runs inside a preview snapshot, inside a package a host serves,
 * and inside a unit test, and an embed has to be compared with the content's own host,
 * never with the host page's.
 */

/** The minimum surface the runtime needs from its window; keeps tests honest. */
export interface RuntimeWindow {
    parent: unknown;
    origin?: string;
    document?: { cookie?: string };
    location?: { href?: string };
}

/**
 * Whether the document runs in a SANDBOXED opaque origin: the one context where an
 * author's nested embeds are known to break, because the sandbox propagates to them.
 *
 * Narrower than "the origin is opaque" on purpose: `file://` is opaque as well, and there
 * the embeds load fine, so treating it as sandboxed would replace working players with
 * links in a package opened from a folder. The runtime checks for:
 *
 * - cookie access throws, which only a sandboxed document does;
 * - the origin is opaque although the document came over http(s), which no unsandboxed
 *   document can be;
 * - an opaque preview document. WebKit can return an empty cookie string there.
 */
export function isSandboxedOpaque(win: RuntimeWindow): boolean {
    try {
        void win.document?.cookie;
    } catch {
        return true;
    }
    if (win.origin !== 'null') return false;
    try {
        const url = new URL(win.location?.href ?? '');
        return (
            url.protocol === 'https:' ||
            url.protocol === 'http:' ||
            url.href === 'about:srcdoc' ||
            url.protocol === 'data:'
        );
    } catch {
        return false;
    }
}

/** Whether this window is nested in another browsing context. */
export function isFramed(win: RuntimeWindow): boolean {
    try {
        return !!win && win.parent !== win;
    } catch {
        // A cross-origin parent throws on access, which means we are framed.
        return true;
    }
}

/**
 * The content document's own location, used both to resolve relative `src` values and
 * to decide what counts as same-host.
 */
export function contentBase(win: RuntimeWindow): string | undefined {
    return win.location?.href;
}

/**
 * Whether a `src` resolves to an https URL on a host other than the content's own.
 *
 * The own-host side is derived by PARSING the base rather than reading
 * `location.hostname`: a document can expose an `href` while leaving `hostname` unset,
 * and reading it blind throws, which the enclosing `try` would swallow as "not
 * cross-origin", leaving every embed as it was.
 */
export function isCrossOriginHttps(src: string, base: string | undefined): boolean {
    try {
        const url = new URL(src, base);
        if (url.protocol !== 'https:') return false;
        const host = url.hostname.toLowerCase().replace(/\.$/, '');
        // A trailing dot is the FQDN-root form of the same vhost, so strip it on both
        // sides or `host.` would read as cross-origin to `host`.
        const here = new URL(base ?? '').hostname.toLowerCase().replace(/\.$/, '');
        return host !== here;
    } catch {
        return false;
    }
}

/** Whether a URL path ends in `.pdf`; PDFs also fail to render under the sandbox. */
export function isPdfUrl(src: string, base: string | undefined): boolean {
    try {
        return /\.pdf$/i.test(new URL(src, base).pathname);
    } catch {
        return false;
    }
}

/**
 * Whether an iframe is one the child offers as a box: any cross-origin https embed, or a
 * PDF. There is deliberately no host list here: the host decides what it shows, and a
 * second list in untrusted content would only invite drift.
 */
export function isExternalEmbed(src: string, base: string | undefined): boolean {
    return isCrossOriginHttps(src, base) || isPdfUrl(src, base);
}
