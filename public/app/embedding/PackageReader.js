// SPDX-License-Identifier: AGPL-3.0
// Standalone reader adapted from ateeducacion/gdrive-exelearning. Only hosts opening local ZIPs need it.
import { inflateSync, strFromU8 } from 'fflate';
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

const MEDIA = /^(audio|video)\//;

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

// The files of the archive and where each one is. fflate reads the same fields, but it needs the whole
// archive in memory and does not tell the position. Stops one entry after the limit.
async function readDirectory(read, total, maxEntries) {
    // The ZIP64 locator, the end record and the longest comment.
    const from = Math.max(0, total - 20 - 22 - 65535);
    const tail = await read(from, total);
    let end = tail.byteLength - 22;
    while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) throw new Error('No directory');
    let count = tail.getUint16(end + 8, true);
    let start = tail.getUint32(end + 16, true);
    if (end >= 20 && tail.getUint32(end - 20, true) === 0x07064b50) {
        const at = Number(tail.getBigUint64(end - 12, true));
        const zip64 = await read(at, at + 56);
        if (zip64.getUint32(0, true) === 0x06064b50) {
            count = zip64.getUint32(32, true);
            start = Number(zip64.getBigUint64(48, true));
        }
    }
    const view = await read(start, from + end);
    const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    const list = [];
    for (let at = 0; count-- && list.length <= maxEntries;) {
        const nameEnd = at + 46 + view.getUint16(at + 28, true);
        const extraEnd = nameEnd + view.getUint16(at + 30, true);
        const entry = {
            name: strFromU8(bytes.subarray(at + 46, nameEnd), !(view.getUint16(at + 8, true) & 2048)),
            compression: view.getUint16(at + 10, true),
            size: view.getUint32(at + 20, true),
            originalSize: view.getUint32(at + 24, true),
            offset: view.getUint32(at + 42, true),
        };
        for (let extra = nameEnd; extra + 4 < extraEnd; extra += 4 + view.getUint16(extra + 2, true)) {
            if (view.getUint16(extra, true) !== 1) continue;
            let field = extra + 4;
            for (const key of ['originalSize', 'size', 'offset']) {
                if (entry[key] !== 0xffffffff) continue;
                entry[key] = Number(view.getBigUint64(field, true));
                field += 8;
            }
            break;
        }
        if (!entry.name.endsWith('/')) list.push(entry);
        at = extraEnd + view.getUint16(at + 32, true);
        if (at > view.byteLength) throw new Error('Truncated directory');
    }
    return { list, start };
}

// The data follows the entry's own header, whose name and extra field have a variable length.
function dataOffset(view, at) {
    return at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
}

/**
 * Read a package from a Blob or an ArrayBuffer. The whole directory is checked before any entry is read.
 * In a Blob, audio and video stored without compression, as the editor does, are parts of it and not
 * copies. A File can change or go away while the course is open, so they are copied out of it. The
 * other entries are binary, and compressed media is one Blob for each file.
 */
export async function readPackage(archive, limits = DEFAULT_LIMITS) {
    const total = archive.size ?? archive.byteLength;
    if (total > limits.maxCompressedBytes) {
        throw new ZipReadError('PACKAGE_TOO_LARGE', 'error.packageTooLarge', {
            size: total, max: limits.maxCompressedBytes,
        });
    }
    const inFile = archive instanceof Blob;
    const read = async (start, end) => inFile
        ? new DataView(await archive.slice(start, end).arrayBuffer())
        : new DataView(archive, start, end - start);
    const max = limits.maxUncompressedBytes;
    const entries = new Map();
    let totalUncompressedBytes = 0;
    try {
        if (!looksLikeZip(inFile ? await archive.slice(0, 4).arrayBuffer() : archive)) {
            throw new ZipReadError('NOT_A_ZIP', 'error.notZip');
        }
        // Give the host a chance to paint. The async fflate API would require blob workers.
        await new Promise(resolve => setTimeout(resolve, 0));
        const { list, start } = await readDirectory(read, total, limits.maxEntries);
        const pending = [];
        for (const { name, compression, size, originalSize, offset } of list) {
            if (entries.size >= limits.maxEntries) {
                throw new ZipReadError('TOO_MANY_ENTRIES', 'error.tooManyEntries', { max: limits.maxEntries });
            }
            const path = normalizeEntryPath(name);
            if (!path || path === '__proto__' || entries.has(path)) {
                throw new ZipReadError('UNSAFE_ENTRY', 'error.unsafeEntry', { name });
            }
            // A stored entry takes `size`, whatever `originalSize` says.
            totalUncompressedBytes += compression ? originalSize : size;
            if (totalUncompressedBytes > max) {
                throw new ZipReadError('PACKAGE_TOO_LARGE', 'error.decompressedTooLarge', { size: totalUncompressedBytes, max });
            }
            // As fflate: more than deflate can expand to, or a method it does not read.
            if (![0, 8].includes(compression) || (compression && originalSize > size * 1032)) throw new Error('Invalid entry');
            entries.set(path);
            const type = inlineMime(path);
            const inPlace = inFile && !compression && MEDIA.test(type);
            pending.push({ path, type, compression, size, originalSize, offset, inPlace });
        }
        pending.sort((a, b) => a.offset - b.offset);
        for (let first = 0, last; first < pending.length; first = last) {
            const { inPlace, offset: from } = pending[first];
            last = first + 1;
            if (inPlace) {
                const { path, type, size } = pending[first];
                const at = from + dataOffset(await read(from, from + 30), 0);
                if (at + size > start) throw new Error('Truncated entry');
                const part = archive.slice(at, at + size, type);
                entries.set(path, archive instanceof File
                    ? await new Response(part.stream(), { headers: { 'content-type': type } }).blob() : part);
                continue;
            }
            // Read together the entries between two that stay in the archive.
            while (last < pending.length && !pending[last].inPlace) last++;
            const block = await read(from, pending[last]?.offset ?? start);
            for (const { path, type, compression, size, originalSize, offset } of pending.slice(first, last)) {
                const at = block.byteOffset + dataOffset(block, offset - from);
                const bytes = new Uint8Array(block.buffer, at, size);
                const content = compression ? inflateSync(bytes, { out: new Uint8Array(originalSize) }) : bytes;
                entries.set(path, MEDIA.test(type) ? new Blob([content], { type }) : compression ? content : content.slice());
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
