/**
 * External media in the isolated ("opaque") editor preview.
 *
 * A provider's player does not work inside a sandboxed document without an origin, so the
 * preview uses the shared external-media family, exactly as a host such as Moodle does
 * (doc/development/external-media-vendoring.md). Its two bundles are core's own assets:
 *
 *  - the CHILD goes into the snapshot, with one script tag in every HTML entry. There it
 *    turns each external embed into a box with a button;
 *  - the HOST is loaded into the editor page, which frames the snapshot, and shows what
 *    the button asks for within the preview frame’s bounds.
 *
 * The tag is the first thing in an entry's head: the child also gives a sandboxed document
 * the web storage it lacks, and the scripts that follow read storage as they load.
 *
 * An entry gains that script tag, and the address of a provider's frame is set aside so the
 * browser asks the provider for nothing while the document loads. Which frames those are
 * is the host bundle's to say (`deferProviderFrames`); nothing else an author wrote changes.
 */

const DIST_PATH = '/app/common/exe_external_media/dist/';
const CHILD_FILE = 'exe-external-media-child.min.js';
const HOST_FILE = 'exe-external-media-host.min.js';

/** Whether a snapshot entry is an HTML document, by path. */
export function isHtmlEntry(path) {
    return /\.x?html?$/i.test(path);
}

/** A snapshot entry as text: entries arrive as strings or as bytes, depending on the transport. */
export function decodeEntry(content) {
    if (content == null) return null;
    return typeof content === 'string' ? content : new TextDecoder().decode(content);
}

/** Where the child lives in a snapshot. */
export const EXTERNAL_MEDIA_CHILD_PATH = `libs/${CHILD_FILE}`;

/** Load the runtime from the matching editor build. */
function assetUrl(file) {
    const basePath = window.eXeLearning?.app?.getBasePath?.() || '';
    const version = window.eXeLearning?.version;
    const query = version ? `?v=${encodeURIComponent(String(version))}` : '';
    return `${basePath}${DIST_PATH}${file}${query}`;
}

/** The child bundle's source, read from the editor's own assets. */
export async function fetchExternalMediaChild() {
    const response = await fetch(assetUrl(CHILD_FILE));
    if (!response.ok) throw new Error(`External media child is unavailable (${response.status})`);
    return response.text();
}

/**
 * The host, loaded into the editor page the first time an isolated preview needs it.
 * The bundle is a classic script that publishes `window.exeExternalMediaHost`.
 */
export function loadExternalMediaHost(owner = window) {
    if (owner.exeExternalMediaHost) return Promise.resolve(owner.exeExternalMediaHost);
    return new Promise((resolve, reject) => {
        const script = owner.document.createElement('script');
        script.src = assetUrl(HOST_FILE);
        script.onload = () => resolve(owner.exeExternalMediaHost);
        script.onerror = () => {
            script.remove();
            reject(new Error('External media host is unavailable'));
        };
        owner.document.head.appendChild(script);
    });
}

// Only registered providers may embed a player outside the opaque document.
// The panel and each detached window own and detach their own attachment.
export function attachPreviewMedia(host, frame, panel) {
    const strings = {
        'Video player': _('Video player'),
        Close: _('Close'),
        'Close video': _('Close video'),
        'Play video': _('Play video'),
        'Open in a new window': _('Open in a new window'),
        'This content cannot be shown here.': _('This content cannot be shown here.'),
        'The browser paused the video. Press Play to continue.': _(
            'The browser paused the video. Press Play to continue.',
        ),
    };
    return host.attach(frame, { panel, inline: true, strings, policy: { strict: true } });
}

/**
 * Add the child to a snapshot file map (path → bytes/string): the file itself, and one
 * script tag for it in every HTML entry, relative to that entry's depth. Every HTML entry
 * also goes through `deferFrames`, the host bundle's `deferProviderFrames`. Entries that
 * are not HTML are returned by reference.
 */
export function addExternalMediaChild(files, childSource, deferFrames = html => html) {
    const output = { [EXTERNAL_MEDIA_CHILD_PATH]: childSource };
    for (const [path, content] of Object.entries(files)) {
        if (!isHtmlEntry(path)) {
            output[path] = content;
            continue;
        }
        const prefix = '../'.repeat(path.split('/').length - 1);
        const tag = `<script src="${prefix}${EXTERNAL_MEDIA_CHILD_PATH}"></script>`;
        const html = deferFrames(decodeEntry(content));
        // First in <head>, before any script of the page; a document without one gets it
        // at the end, where it still runs before DOMContentLoaded and cannot disturb a doctype.
        output[path] = html.includes(tag)
            ? html
            : html.replace(/<head(?:\s[^>]*)?>|$/i, match => (match ? match + tag : tag));
    }
    return output;
}
