// SPDX-License-Identifier: AGPL-3.0
// Standalone reader adapted from ateeducacion/gdrive-exelearning. Only hosts opening local ZIPs need it.
import { unzipSync } from 'fflate';
import { cancelPreviewDocument, loadPreviewDocument } from '../workarea/interface/elements/preview/previewDocument.js';
import {
    addExternalMediaChild, collectImages, decodeEntry, inlineMime, inlineResources,
    isHtmlEntry, packageEntry, replacePdfEmbedsWithLinks,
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
            filter({ name, originalSize }) {
                if (name.endsWith('/')) return false;
                if (paths.size >= limits.maxEntries) {
                    throw new ZipReadError('TOO_MANY_ENTRIES', 'error.tooManyEntries', { max: limits.maxEntries });
                }
                const path = normalizeEntryPath(name);
                if (!path || path === '__proto__' || paths.has(path)) {
                    throw new ZipReadError('UNSAFE_ENTRY', 'error.unsafeEntry', { name });
                }
                paths.set(path, name);
                declared += originalSize;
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
const links = `<script>
document.addEventListener('click', event => {
    const href = event.target.closest('a[href]')?.getAttribute('href');
    if (event.defaultPrevented || !href || /^(#|blob:|data:|javascript:)/i.test(href)) return;
    event.preventDefault();
    parent.postMessage({ type: 'exe-package-link', href }, '*');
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
export function renderPackage(frame, input, { child, root, teacher = false, retryLabel }) {
    const files = addExternalMediaChild(
        Object.fromEntries(input.entries), child, window.exeExternalMediaHost.deferProviderFrames,
    );
    const inventory = collectImages(files);
    let page = input.indexEntry;

    function show(path, url) {
        const assets = new Map(inventory.assets);
        const html = inlineResources(decodeEntry(files[path]), files, assets, path, root);
        const body = replacePdfEmbedsWithLinks(html, files, path, 'PDF');
        page = path;
        loadPreviewDocument(frame, body + links, assets, { page, images: inventory.images, teacher, retryLabel, url });
    }

    function receive({ source, origin, data }) {
        if (!source || source !== frame.contentWindow || origin !== 'null') return;
        const { type, href } = data ?? {};
        if (type === 'exe-download-elpx' && navigator.userActivation.isActive) {
            openAttachment(input.bytes, input.filename);
            return;
        }
        if (type !== 'exe-package-link' || typeof href !== 'string') return;
        const entry = packageEntry(files, href, page);
        if (entry && isHtmlEntry(entry.path)) {
            show(entry.path, entry.url);
        } else if (navigator.userActivation.isActive) {
            if (entry && input.entries.has(entry.path)) {
                openAttachment(entry.content, entry.path.split('/').pop() || 'download');
            } else if (/^(https?:\/\/|\/\/|mailto:|tel:)/i.test(href)) {
                window.open(href, '_blank', 'noopener,noreferrer');
            }
        }
    }

    function dispose() {
        window.removeEventListener('message', receive);
        cancelPreviewDocument(frame);
    }
    window.addEventListener('message', receive);
    try {
        show(page);
        return dispose;
    } catch (error) {
        dispose();
        throw error;
    }
}
