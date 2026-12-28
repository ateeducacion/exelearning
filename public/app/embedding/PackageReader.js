// SPDX-License-Identifier: AGPL-3.0
// Standalone reader adapted from ateeducacion/gdrive-exelearning. Only hosts opening local ZIPs need it.
import { inflateSync, strFromU8 } from 'fflate';
import { openExternalLink } from '../../../src/shared/external-media/links.ts';
import {
    previewLinks,
    cancelPreviewDocument,
    loadPreviewDocument,
    PREVIEW_SANDBOX,
} from '../workarea/interface/elements/preview/previewDocument.js';
import {
    addExternalMediaChild, collectImages, indexLegacyNames, inlineMime, isHtmlEntry, packageLink, preparePreviewPage,
} from '../workarea/interface/elements/preview/previewResources.js';

export { PREVIEW_SANDBOX };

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

function checkSize(size, max) {
    if (size > max) throw new ZipReadError('PACKAGE_TOO_LARGE', 'error.packageTooLarge', { size, max });
}

/** Limit the decoded response as it arrives, even without a reliable Content-Length. */
export async function readPackageResponse(response, onProgress, limits = DEFAULT_LIMITS) {
    const max = limits.maxCompressedBytes;
    const total = response.headers.has('Content-Encoding') ? 0 : Number(response.headers.get('Content-Length')) || 0;
    if (total > max) {
        response.body?.cancel().catch(() => {});
        checkSize(total, max);
    }
    if (!response.body) {
        const blob = await response.blob();
        checkSize(blob.size, max);
        return blob;
    }
    let received = 0;
    const progress = new TransformStream({
        transform(chunk, controller) {
            received += chunk.byteLength;
            checkSize(received, max);
            onProgress?.(received, total);
            controller.enqueue(chunk);
        },
    });
    try {
        return await new Response(response.body.pipeThrough(progress), { headers: response.headers }).blob();
    } catch (error) {
        // Some browsers replace stream errors with a generic fetch failure.
        checkSize(received, max);
        throw error;
    }
}

/** Root-level web exports take precedence over a legacy project marker or extension. */
export function inspectPackage(entries, filename = '') {
    const indexEntry = ['index.html', 'index.htm'].find(name => entries.has(name));
    if (indexEntry) return { indexEntry, legacy: false };
    const legacy = /\.elp$/i.test(filename) || Array.from(entries.keys()).some(name => /^contentv\d+(?:\.|$)/.test(name));
    return { indexEntry: null, legacy };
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

const READ_SIZE = 4 * 1024 * 1024;

/** Snapshot a Blob without asking WebKit to read or stream a large file in one operation. */
export function fileResponse(file) {
    let offset = 0;
    const stream = file.size <= READ_SIZE ? file.stream() : new ReadableStream({
        async pull(controller) {
            const part = file.slice(offset, offset + READ_SIZE);
            controller.enqueue(new Uint8Array(await part.arrayBuffer()));
            offset += part.size;
            if (offset >= file.size) controller.close();
        },
    });
    return new Response(stream, { headers: { 'content-type': file.type } });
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
 * Pass onlyPath to extract a thumbnail without inflating or copying the rest of the course.
 */
export async function readPackage(archive, limits = DEFAULT_LIMITS, onlyPath) {
    const total = archive.size ?? archive.byteLength;
    checkSize(total, limits.maxCompressedBytes);
    const inFile = archive instanceof Blob;
    const read = async (start, end) => {
        if (!inFile) return new DataView(archive, start, end - start);
        const part = archive.slice(start, end);
        return new DataView(await (part.size > READ_SIZE ? fileResponse(part) : part).arrayBuffer());
    };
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
            if (onlyPath && path !== onlyPath) continue;
            const type = inlineMime(path);
            const inPlace = inFile && !compression && MEDIA.test(type);
            pending.push({ path, type, compression, size, originalSize, offset, inPlace });
        }
        if (onlyPath) entries.clear(); // All names were needed for the duplicate check.
        pending.sort((a, b) => a.offset - b.offset);
        for (let first = 0, last; first < pending.length; first = last) {
            const { inPlace, offset: from } = pending[first];
            last = first + 1;
            if (inPlace) {
                const { path, type, size } = pending[first];
                const at = from + dataOffset(await read(from, from + 30), 0);
                if (at + size > start) throw new Error('Truncated entry');
                const part = archive.slice(at, at + size, type);
                entries.set(path, archive instanceof File ? await fileResponse(part).blob() : part);
                continue;
            }
            // Read together the entries between two that stay in the archive.
            while (last < pending.length && !pending[last].inPlace) last++;
            let end = pending[last]?.offset ?? start;
            if (onlyPath && inFile) {
                end = from + dataOffset(await read(from, from + 30), 0) + pending[first].size;
                if (end > start) throw new Error('Truncated entry');
            }
            const block = await read(from, end);
            for (const { path, type, compression, size, originalSize, offset } of pending.slice(first, last)) {
                const at = block.byteOffset + dataOffset(block, offset - from);
                if (at + size > block.byteOffset + block.byteLength) throw new Error('Truncated entry');
                const bytes = new Uint8Array(block.buffer, at, size);
                const content = compression ? inflateSync(bytes, { out: new Uint8Array(originalSize) }) : bytes;
                // Firefox can lose seek support for an in-memory media Blob sent through a MessagePort.
                entries.set(path, MEDIA.test(type)
                    ? await new Response(content, { headers: { 'content-type': type } }).blob()
                    : compression ? content : content.slice());
            }
        }
    } catch (error) {
        if (error instanceof ZipReadError) throw error;
        throw new ZipReadError('CORRUPT', 'error.zipDecode', undefined, { cause: error });
    }
    return { entries, totalUncompressedBytes };
}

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
    child, root = '', teacher = false, retryLabel, initial, onNavigate, onMissing, onDownload, onPage, openExternal = true, storage = {},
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
        loadPreviewDocument(frame, result.html + previewLinks(false, !!openExternal), result.assets, {
            page, images: inventory.images, teacher, retryLabel, url, storage, onLink: follow, onPage,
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
        const entry = packageLink(files, href, page);
        if (entry?.isPage) {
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

/** Mount a dedicated course frame. Hosts that already manage media use renderPackage directly. */
export function mountPackage(frame, input, options) {
    frame.setAttribute('sandbox', PREVIEW_SANDBOX);
    let media = window.exeExternalMediaHost.attach(frame, { inline: true, policy: { strict: true } });
    let dispose;
    function close() {
        if (!media) return;
        dispose?.();
        media.detach();
        media = null;
        frame.remove();
    }
    try {
        dispose = renderPackage(frame, input, options);
        close.navigate = dispose.navigate;
        return close;
    } catch (error) {
        // Keep the host's placeholder available for its error UI.
        media.detach();
        throw error;
    }
}
