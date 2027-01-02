/**
 * For a host that prepares the content document itself: take a provider's frame address
 * out of `src` before any browser parses the document.
 *
 * The child replaces an external frame with a box as soon as the document runs, but by
 * then the parser has already asked the provider for the frame once. A host that has the
 * document as text, as the editor's isolated preview does, closes that gap here: the
 * address moves to `DEFERRED_SRC_ATTR`, which no browser requests and the child reads as it
 * reads `src`. The alternative, a `frame-src` policy on the document, would also refuse
 * every frame this function does not touch.
 *
 * It touches only what the registry knows: a video the host will offer a player for. A
 * map, an applet, an H5P activity, a document and the package's own pages stay exactly as
 * the author wrote them. Text in, text out, so the author's markup is never re-serialised.
 * A tag it cannot read is left alone, which is today's behaviour and not a failure.
 *
 * Use it only on a document that will run the child in a sandbox: anywhere else nothing
 * puts the address back.
 */
import { DEFERRED_SRC_ATTR } from '../protocol/messages';
import { parseExternalMedia } from '../providers/registry';

const FRAME_TAG = /<iframe\b[^>]*>/gi;
/** The `src` attribute of a tag: preceded by a space, so `data-src` and `srcdoc` are not it. */
const SRC = /(\s)src(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))/i;

/** Whether an attribute value, as written in the markup, is a provider's video. */
function isProviderVideo(written: string): boolean {
    try {
        // `&amp;` is how a query is written in an attribute; `//host/…` is a provider's own snippet.
        return !!parseExternalMedia(new URL(written.replace(/&amp;/g, '&'), 'https://deferred.invalid').href);
    } catch {
        return false;
    }
}

export function deferProviderFrames(html: string): string {
    return html.replace(FRAME_TAG, tag =>
        tag.replace(SRC, (attribute, space: string, rest: string, double?: string, single?: string, bare?: string) =>
            isProviderVideo(double ?? single ?? bare ?? '') ? `${space}${DEFERRED_SRC_ATTR}${rest}` : attribute,
        ),
    );
}
