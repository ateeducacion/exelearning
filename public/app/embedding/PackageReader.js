// SPDX-License-Identifier: AGPL-3.0
// Standalone reader adapted from ateeducacion/gdrive-exelearning. Only hosts opening local ZIPs need it.
import { unzipSync } from 'fflate';
import { openExternalLink } from '../../../src/shared/external-media/links.ts';
import {
    cancelledPageLink,
    cancelPreviewDocument,
    loadPreviewDocument,
} from '../workarea/interface/elements/preview/previewDocument.js';
import {
    addExternalMediaChild, collectImages, indexLegacyNames, inlineMime, isHtmlEntry, packageEntry, preparePreviewPage,
} from '../workarea/interface/elements/preview/previewResources.js';

export { PREVIEW_SANDBOX } from '../workarea/interface/elements/preview/previewDocument.js';

export const DEFAULT_LIMITS = Object.freeze({
    maxEntries: 5000,
    maxUncompressedBytes: 500 * 1024 * 1024,
    maxCompressedBytes: 250 * 1024 * 1024,
});

export class ZipReadError extends Error {
    constructor(code, key, params, options) {
        super(code, options);
        this.name = 'ZipReadError';
        this.code = code;
        this.key = key;
        this.params = params;
    }
}

export function normalizeEntryPath(name) {
    if (name.includes('\0')) return null;
    const parts = [];
    for (const part of name.split(/[\\/]/)) {
        if (!part || part === '.') continue;
        if (part === '..') {
            if (!parts.pop()) return null;
        } else {
            parts.push(part);
        }
    }
    return parts.join('/') || null;
}

export function looksLikeZip(buffer) {
    return buffer.byteLength >= 4 && new DataView(buffer).getUint32(0, true) === 0x04034b50;
}

/** Keep entries binary. Check the directory before allocating and the decoded sizes before use. */
export async function readPackage(buffer, limits = DEFAULT_LIMITS) {
    if (buffer.byteLength > limits.maxCompressedBytes) {
        throw new ZipReadError('PACKAGE_TOO_LARGE', 'error.packageTooLarge', {
            size: buffer.byteLength, max: limits.maxCompressedBytes,
        });
    }
    if (!looksLikeZip(buffer)) throw new ZipReadError('NOT_A_ZIP', 'error.notZip');

    // Give the host a chance to paint. The async fflate API would require blob workers.
    await new Promise(resolve => setTimeout(resolve, 0));
    const paths = new Map();
    const entries = new Map();
    const max = limits.maxUncompressedBytes;
    function checkSize(size) {
        if (size > max) throw new ZipReadError('PACKAGE_TOO_LARGE', 'error.decompressedTooLarge', { size, max });
    }

    let declared = 0;
    let totalUncompressedBytes = 0;
    try {
        const decoded = unzipSync(new Uint8Array(buffer), {
            filter({ name, size, originalSize, compression }) {
                if (name.endsWith('/')) return false;
                if (paths.size >= limits.maxEntries) {
                    throw new ZipReadError('TOO_MANY_ENTRIES', 'error.tooManyEntries', { max: limits.maxEntries });
                }
                const path = normalizeEntryPath(name);
                if (!path || path === '__proto__' || paths.has(path)) {
                    throw new ZipReadError('UNSAFE_ENTRY', 'error.unsafeEntry', { name });
                }
                paths.set(path, name);
                // fflate copies a stored entry by `size`, whatever `originalSize` says.
                declared += compression ? originalSize : size;
                checkSize(declared);
                return true;
            },
        });
        for (const [path, name] of paths) {
            const data = decoded[name];
            totalUncompressedBytes += data.byteLength;
            checkSize(totalUncompressedBytes);
            const type = inlineMime(path);
            if (/^(audio|video)\//.test(type)) {
                // Keep one reusable Blob. Only release the decoder's own buffer, never the original ELPX.
                entries.set(path, new Blob([data], { type }));
                if (data.buffer !== buffer && data.byteLength === data.buffer.byteLength) data.buffer.transfer?.(0);
            } else {
                entries.set(path, data);
            }
        }
    } catch (error) {
        if (error instanceof ZipReadError) throw error;
        throw new ZipReadError('CORRUPT', 'error.zipDecode', undefined, { cause: error });
    }
    return { entries, totalUncompressedBytes };
}

// Runs in the opaque document. The parent resolves links against the current package.
// A cancelled click is followed only where the shared rule gives it an address.
const links = openExternal => `<script>
document.addEventListener('click', event => {
    const link = event.target.closest('a[href]');
    let href = link?.getAttribute('href');
    if (!href || /^(#|data:|javascript:)/i.test(href)) return;
    if (event.defaultPrevented && !(href = (${cancelledPageLink})(event, link, href))) return;
    // The sandbox opens no window. The reader opens a packaged file that a link wants in a new one,
    // unless the browser is to download it, which the sandbox allows.
    if (/^blob:/i.test(href) && (link.hasAttribute('download') || !/^_blank$/i.test(link.target))) return;
    if (!${openExternal} && /^(?:https?:|\\/\\/)/i.test(href)) return event.stopPropagation();
    event.preventDefault();
    window.__exeNavigate(href);
});
</script>`;

function openAttachment(bytes, name) {
    const pdf = /\.pdf$/i.test(name);
    const type = pdf ? 'application/pdf' : 'application/octet-stream';
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    if (pdf) {
        window.open(url, '_blank', 'noopener,noreferrer');
    } else {
        const link = document.createElement('a');
        link.href = url;
        link.download = name;
        link.click();
    }
}

/** The host supplies an opaque frame and a verified external-media player. Dispose before replacing the package. */
export function renderPackage(frame, input, {
    child, root = '', teacher = false, retryLabel, initial, onNavigate, onMissing, onDownload, openExternal = true, storage = {},
}) {
    const files = addExternalMediaChild(
        Object.fromEntries(input.entries), child, window.exeExternalMediaHost.deferProviderFrames,
    );
    if (root === '') indexLegacyNames(files);
    const inventory = collectImages(files, root === '');
    let page;
    let closed = false;

    function show({ path, search = '', hash = '' }) {
        if (closed) return;
        if (typeof path !== 'string' || !Object.hasOwn(files, path) || !isHtmlEntry(path)) throw new Error('Missing course page');
        const result = preparePreviewPage(files, inventory, path, root, 'PDF');
        if (!result) throw new Error('Empty course page');
        const url = new URL('https://preview.invalid/');
        url.search = search;
        url.hash = hash;
        page = path;
        loadPreviewDocument(frame, result.html + links(!!openExternal), result.assets, {
            page, images: inventory.images, teacher, retryLabel, url, storage, onLink: follow,
        });
    }

    function activated() {
        return frame.ownerDocument.activeElement === frame && navigator.userActivation?.isActive;
    }

    function receive({ source, origin, data }) {
        if (!source || source !== frame.contentWindow || origin !== 'null' || data?.type !== 'exe-download-elpx' || !activated()) return;
        if (onDownload) onDownload();
        else if (input.bytes) openAttachment(input.bytes, input.filename);
        else onMissing?.();
    }

    function follow(href) {
        const entry = packageEntry(files, href, page);
        if (entry && isHtmlEntry(entry.path)) {
            const position = { path: entry.path, search: entry.url.search, hash: entry.url.hash };
            if (onNavigate) onNavigate(position);
            else show(position);
        } else if (activated()) {
            if (entry && input.entries.has(entry.path)) {
                openAttachment(entry.content, entry.path.split('/').pop() || 'download');
            } else if (/^(mailto:|tel:)/i.test(href) || (openExternal && /^(https?:\/\/|\/\/)/i.test(href))) {
                openExternalLink(window, href, location.href);
            } else {
                onMissing?.();
            }
        }
    }

    function dispose() {
        closed = true;
        window.removeEventListener('message', receive);
        cancelPreviewDocument(frame);
    }
    window.addEventListener('message', receive);
    try {
        show(initial ?? { path: input.indexEntry });
        dispose.navigate = show;
        return dispose;
    } catch (error) {
        dispose();
        throw error;
    }
}
