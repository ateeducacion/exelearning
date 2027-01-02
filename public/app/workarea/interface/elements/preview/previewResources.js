/** Resolve exported entries and prepare local resources for one opaque document. */
import { escapeHtml } from '../../../utils/escapeHtml.js';

const PREVIEW_MIME_TYPES = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml',
    webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
    woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
    eot: 'application/vnd.ms-fontobject', css: 'text/css', json: 'application/json', js: 'text/javascript', mjs: 'text/javascript',
    html: 'text/html', htm: 'text/html', glb: 'model/gltf-binary', stl: 'model/stl',
    mp3: 'audio/mpeg', mp4: 'video/mp4', m4v: 'video/mp4', m4a: 'audio/mp4', webm: 'video/webm',
    mov: 'video/quicktime', avi: 'video/x-msvideo', mkv: 'video/x-matroska',
    aac: 'audio/aac', flac: 'audio/flac',
    ogg: 'audio/ogg', oga: 'audio/ogg', ogv: 'video/ogg', wav: 'audio/wav', vtt: 'text/vtt',
};

/** Whether a snapshot entry is an HTML document, by path. */
export function isHtmlEntry(path) {
    return /\.x?html?$/i.test(path);
}

/** A snapshot entry as text: the exporter supplies strings or bytes. */
export function decodeEntry(content) {
    if (content == null) return null;
    return typeof content === 'string' ? content : new TextDecoder().decode(content);
}

export const CHILD_FILE = 'exe-external-media-child.min.js';
export const EXTERNAL_MEDIA_CHILD_PATH = 'libs/' + CHILD_FILE;

/**
 * Add the child to a snapshot file map (path → bytes/string): the file itself, and one
 * script tag for it in every document, relative to that entry's depth. Every HTML entry
 * also goes through `deferFrames`, the host bundle's `deferProviderFrames`. Entries that
 * are not HTML are returned by reference.
 */
export function addExternalMediaChild(files, childSource, deferFrames = html => html) {
    const output = { [EXTERNAL_MEDIA_CHILD_PATH]: childSource };
    for (const [path, content] of Object.entries(files)) {
        if (path === EXTERNAL_MEDIA_CHILD_PATH) continue;
        if (!isHtmlEntry(path)) {
            output[path] = content;
            continue;
        }
        const prefix = '../'.repeat(path.split('/').length - 1);
        const tag = `<script src="${prefix}${EXTERNAL_MEDIA_CHILD_PATH}"></script>`;
        const html = deferFrames(decodeEntry(content));
        // First in <head>, before any script of the page; a document without one gets it
        // at the end, where it still runs before DOMContentLoaded and cannot disturb a doctype.
        // Templates are inserted into a document that already has the player.
        const fragment = /^idevices\/[\w-]+\/[\w.-]+\.html$/i.test(path) && !/<(?:!doctype\s+html|html|head|body)\b/i.test(html);
        output[path] = fragment || html.includes(tag)
            ? html
            : html.replace(/<head(?:\s[^>]*)?>|$/i, match => (match ? match + tag : tag));
    }
    return output;
}

// Legacy web exports used directory indexes and case-insensitive paths. Exact names always win.
const legacyNames = new WeakMap();

export function indexLegacyNames(files) {
    const names = new Map();
    for (const path of Object.keys(files)) {
        const lower = path.toLowerCase();
        if (!names.has(lower)) names.set(lower, path);
    }
    legacyNames.set(files, names);
}

// A reference as the browser reads it from the markup. File names may hold & or an apostrophe.
const ENTITIES = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };
function decodeAttribute(value) {
    return value.replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|quot|apos|lt|gt));/gi, (match, dec, hex, name) => {
        if (name) return ENTITIES[name.toLowerCase()];
        const code = dec ? Number(dec) : parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    });
}

/** Resolve within the exported package. Never substitute a different file with the same basename. */
export function packageEntry(files, ref, page = 'index.html') {
    if (typeof ref !== 'string' || /^(?:[a-z][a-z0-9+.-]*:|\/|#|\?)/i.test(ref)) return;
    try {
        const url = new URL(ref, 'https://preview.invalid/' + page);
        if (url.origin !== 'https://preview.invalid') return;
        let path = decodeURIComponent(url.pathname.slice(1));
        if (!Object.hasOwn(files, path)) {
            const names = legacyNames.get(files);
            if (!names) return;
            const key = path.toLowerCase();
            path = names.get(key) ?? names.get(key.replace(/\/?$/, '/') + 'index.html');
        }
        if (path && Object.hasOwn(files, path)) return { path, url, content: files[path] };
    } catch {
        // Invalid escapes do not name a packaged resource.
    }
}

// A query-only link names the current page. Asset URLs must still name a file.
export function packageLink(files, href, page = 'index.html') {
    const ref = href.startsWith('?') ? encodeURIComponent(page.split('/').pop()) + href : href;
    const entry = packageEntry(files, ref, page);
    if (entry) return { ...entry, isPage: isHtmlEntry(entry.path) };
}

// Games may pick an image synchronously at run time. Share the inventory, never an object URL.
export function collectImages(files, packagedIcons = false) {
    const assets = new Map();
    const images = [];
    for (const name of Object.keys(files)) {
        if (!/^(?:content\/resources|theme)\//.test(name) && !(packagedIcons && name.startsWith('idevices/'))) continue;
        if (!inlineMime(name).startsWith('image/')) continue;
        inlineUrl(files[name], name, assets);
        images.push([name, assets.get(files[name]).index]);
    }
    return { assets, images };
}

/** Prepare the same local document for the editor and readers. Each host owns navigation and PDF UI. */
export function preparePreviewPage(files, inventory, page, root, pdfLabel) {
    const source = decodeEntry(files[page]);
    if (!source) return;
    const assets = new Map(inventory.assets);
    const html = inlineResources(source, files, assets, page, root);
    return { html: replacePdfEmbedsWithLinks(html, files, page, pdfLabel), assets };
}

// A standalone course cannot request an editor URL. Let MathJax resolve its own dependencies
// and replace the final paths with URLs minted in this document, including lazy SVG glyphs.
function packagedMath(files, assets) {
    const main = 'libs/exe_math/tex-mml-svg.js';
    const paths = {};
    for (const [name, content] of Object.entries(files)) {
        if (name.startsWith('libs/exe_math/') && name.endsWith('.js')) paths[name] = inlineUrl(content, name, assets);
    }
    if (!paths[main]) throw new Error('The package does not include MathJax');
    const table = JSON.stringify(paths).replaceAll('<', '\\u003c');
    return `<script>{
        const files = ${table};
        const loader = (window.MathJax ??= {}).loader ??= {};
        loader.paths = { ...loader.paths, mathjax: 'https://preview.invalid/libs/exe_math', fonts: '[mathjax]/fonts' };
        (loader.pathFilters ??= []).push([ref => {
            const name = ref.name.replace('https://preview.invalid/', '');
            if (Object.hasOwn(files, name)) ref.name = files[name];
            return true;
        }, 40]);
    }</script><script src="${paths[main]}"></script>`;
}

// A negated quote class handles embedded media without recursing once per byte.
/** Resolve local references into the page's own asset map. The installed root ends in a slash. */
export function inlineResources(html, files, assets, page = 'index.html', root = '/', nested = false) {
    const local = ref => packageEntry(files, ref, page)?.content;
    const attribute = ref => packageEntry(files, decodeAttribute(ref), page);
    // A nested frame cannot read a blob URL minted by its opaque parent.
    if (!nested) {
        html = html.replace(/(<iframe\b[^>]*?\ssrc=)("[^"]+"|'[^']+')/gi, (match, prefix, value) => {
            const quote = value[0];
            const path = attribute(value.slice(1, -1))?.path;
            if (!path || !isHtmlEntry(path)) return match;
            if (!assets.has(path)) {
                // Render just the requested document of an extracted website, within its own directory.
                const directory = path.slice(0, path.lastIndexOf('/') + 1);
                const child = (requested = path) => {
                    if (typeof requested !== 'string' || !requested.startsWith(directory) ||
                        !isHtmlEntry(requested) || !Object.hasOwn(files, requested)) return;
                    const inner = new Map();
                    const body = inlineResources(decodeEntry(files[requested]), files, inner, requested, root, true);
                    return { html: body, page: requested, blobs: Array.from(inner.values(), item => item.blob) };
                };
                assets.set(path, { index: assets.size, child });
            }
            return prefix + quote + 'exe-preview-asset:' + assets.get(path).index + quote;
        });
    }
    // Some iDevices also store URLs in data attributes and escaped JSON.
    html = html.replace(/(\s(?:href|src|data|data-model-src|data-magnifysrc)=)("[^"]+"|'[^']+')/gi,
        (match, name, value) => {
            if (!/^["'](?:\.\.?\/)*content\/resources\//i.test(value)) return match;
            const quote = value[0];
            const path = decodeAttribute(value.slice(1, -1));
            // Ordinary document links open in the viewer.
            const mime = inlineMime(path);
            const embedded = !/^\shref/i.test(name);
            if (!/^(image|audio|video)\//.test(mime) && !(embedded && /^(text\/html|model\/)/.test(mime))) return match;
            const entry = packageEntry(files, path, page);
            if (!entry?.content) return match;
            const media = /^(audio|video)\//.test(mime) ? fileName(entry.path) : '';
            const url = inlineUrl(entry.content, path, assets);
            if (!embedded && media) assets.get(entry.content).href = path;
            return name + quote + url + media + quote;
        },
    );
    // JSON iDevices can offer any packaged file for download.
    html = html.replace(/&quot;((?:\.\.?\/)*content\/resources\/(?!&quot;)[^"<>]+?)(?=&quot;|["<>]|$)/gi, (match, path) => {
        const entry = attribute(path);
        return entry?.content ? '&quot;' + inlineUrl(entry.content, entry.path, assets) : match;
    });
    html = html.replace(
        /(data-idevice-path="((?:\.\.?\/)*idevices\/[\w-]+\/)"[^>]*?data-idevice-template=")([\w.-]+\.html)"/gi,
        (match, prefix, dir, file) => {
            const template = decodeEntry(local(dir + file));
            if (!template) return match;
            return prefix + escapeHtml(template) + '"';
        },
    );
    // Standalone readers resolve dynamic icons from the package instead of an editor URL.
    if (root) html = html.replace(/data-idevice-path="(?:\.\.?\/)*idevices\/([\w-]+)\/"/gi,
        (_, name) => 'data-idevice-path="' + root + 'files/perm/idevices/base/' + name + '/export/"',
    );

    // Inline styles resolve against the document. Linked sheets have their own directory.
    html = html.replace(/<style\b[^>]*>[\s\S]*?<\/style>|\sstyle\s*=\s*(["']).*?\1/gis,
        (style, quote) => inlineCssUrls(
            style, page, files, assets, quote === '"' ? "'" : '"', quote ? decodeAttribute : undefined,
        ),
    );

    // Inline CSS: <link rel="stylesheet" href="path"> (any attribute order)
    html = html.replace(
        /<link\s+(?=[^>]*rel=["']stylesheet["'])[^>]*?\bhref=("[^"]+"|'[^']+')[^>]*>/gi,
        (match, value) => {
            const href = value.slice(1, -1);
            const sheet = attribute(href);
            const content = decodeEntry(sheet?.content);
            if (content) {
                const css = inlineCssUrls(content, sheet.path, files, assets);
                const escaped = css.replace(/<\/style/gi, '<\\/style');
                const safeHref = href.replace(/\*\//g, '* /');
                return `<style>/* ${safeHref} */\n${escaped}</style>`;
            }
            return match;
        },
    );

    // A classic inline script ignores defer. Put it after the markup so it can use the body.
    const deferred = [];
    html = html.replace(
        /<script\b[^>]*?\ssrc=("[^"]+"|'[^']+')[^>]*>[^<]*<\/script>/gi,
        (match, value) => {
            const src = decodeAttribute(value.slice(1, -1));
            // MathJax locates its own extensions and glyph ranges relative to its script.
            if (/^(?:\.\.?\/)*libs\/exe_math\/tex-mml-svg\.js$/i.test(src)) {
                if (!root) return packagedMath(files, assets);
                return '<script src="' + root + 'app/common/exe_math/tex-mml-svg.js"></script>';
            }
            // An opaque document cannot fetch the export manifest's relative paths.
            if (src.endsWith('libs/exe_elpx_download/exe_elpx_download.js')) {
                return "<script>window.downloadElpx = () => parent.postMessage({type:'exe-download-elpx'},'*');</script>";
            }
            let content = decodeEntry(local(src));
            if (content) {
                if (root && /^(?:\.\.?\/)*libs\/common\.js$/i.test(src)) {
                    content = 'window.MATHJAX_BASE_PATH=' + JSON.stringify(root + 'app/common/exe_math') + ';\n' + content;
                }
                const dir = src.slice(0, src.lastIndexOf('/') + 1);
                const sibling = (original, prefix, name, suffix) => {
                    const file = local(dir + name);
                    return file ? prefix + inlineUrl(file, name, assets) + suffix : original;
                };
                // Relative imports have no directory in a data document. Resolve packaged module siblings.
                const module = /\stype=["']module["']/i.test(match);
                if (module) content = content.replace(/(\b(?:from|import)\s*(?:\(\s*)?["'])\.\/([\w.-]+\.m?js)(["'])/g, sibling);
                // In Playground the installed iDevice directory belongs to a worker the opaque frame cannot use.
                if (/^(?:\.\.?\/)*idevices\/([\w-]+)\/\1\.js$/i.test(src)) {
                    const icon = /(`|\bsrc=["'])\$\{(?:path|(?:[$\w]+\.)?idevicePath)\}([\w.-]+\.(?:png|svg|jpe?g|gif|webp))(["'`])/g;
                    content = content.replace(icon, sibling);
                }
                // Escape </script> inside JS to prevent premature tag closing
                const escaped = content.replace(/<\/script/gi, '<\\/script');
                const safeSrc = src.replace(/\*\//g, '* /');
                const script = `<script${module ? ' type="module"' : ''}>/* ${safeSrc} */\n${escaped}</script>`;
                if (module || !/\sdefer(?=[\s=>])/i.test(match) || /\sasync(?=[\s=>])/i.test(match)) return script;
                deferred.push(script);
                return '';
            }
            return match;
        },
    );

    if (deferred.length) html = html.replace(/<\/body\s*>\s*(?:<\/html\s*>\s*)?$|$/i, end => deferred.join('') + end);

    // Only exact, literal package references can be resolved before execution.
    html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, script => script.replace(
        /(\b(?:fetch|import)\s*\(\s*)("[^"\\]+"|'[^'\\]+')(?=\s*[,)])/g,
        (match, prefix, value) => {
            const quote = value[0];
            const ref = value.slice(1, -1);
            const file = local(ref);
            return file ? prefix + quote + inlineUrl(file, ref, assets) + quote : match;
        },
    ));

    // Skip quoted text in other attributes, even when it contains a literal src= example.
    const mediaAttribute = /"[^"]*"|'[^']*'|(\s(?:src|poster)\s*=\s*)(?:(["'])(.*?)\2|([^\s"'`<>]+))/gis;
    return html.replace(/<(img|video|audio|source|track)\b[^>]*>/gi, (tag, kind) =>
        tag.replace(mediaAttribute, (match, name, quote = '"', value, bare) => {
            if (!name) return match;
            const entry = attribute(value ?? bare);
            const content = entry?.content;
            if (!(content instanceof ArrayBuffer || content instanceof Uint8Array || content instanceof Blob)) return match;
            // The source of every one of these tags but an image, and never a poster.
            const media = /^\ssrc/i.test(name) && !/^img$/i.test(kind) ? fileName(entry.path) : '';
            return name + quote + inlineUrl(content, entry.path, assets) + media + quote;
        }),
    );
}

// Page scripts and the media player read the kind of an audio, video or subtitle file, and the label
// of its download link, from the last segment of its address. One minted in the frame has no name,
// so the name follows it as a fragment.
function fileName(path) {
    return '#/' + encodeURIComponent(path.split('/').pop()).replaceAll("'", '%27');
}

// Stylesheet references resolve against the sheet, inline styles against the page.
function inlineCssUrls(css, cssPath, files, assets, quote = '"', decode = ref => ref) {
    return css.replace(/url\(\s*(?:(?=(["']|&quot;|&#39;)(?!\1)(.+?)\1)\1\2\1|([^"')]+?))\s*\)/gi, (match, _quote, quoted, bare) => {
        const entry = packageEntry(files, decode(quoted ?? bare), cssPath);
        return entry?.content ? `url(${quote}${inlineUrl(entry.content, entry.path, assets)}${quote})` : match;
    });
}

// A native media Blob keeps its backing store through structured clone.
function inlineUrl(content, path, assets) {
    if (!assets.has(content)) {
        const type = inlineMime(path);
        let blob = content instanceof Blob ? content : new Blob([content], { type });
        if (type.startsWith('image/') && blob.type !== type) blob = blob.slice(0, blob.size, type);
        assets.set(content, { index: assets.size, blob });
    }
    return 'exe-preview-asset:' + assets.get(content).index;
}

export function inlineMime(path) {
    const ext = path.split(/[?#]/)[0].split('.').pop().toLowerCase();
    return Object.hasOwn(PREVIEW_MIME_TYPES, ext) ? PREVIEW_MIME_TYPES[ext] : 'application/octet-stream';
}

// PDF.js runs in its own trusted tab. Only rewrite PDFs present in this export.
export function replacePdfEmbedsWithLinks(html, files, page, label) {
    if (!/\.pdf/i.test(html)) return html;
    const replace = (original, value) => {
        const ref = decodeAttribute(value.slice(1, -1));
        if (!/\.pdf(?:[?#]|$)/i.test(ref)) return original;
        const entry = packageEntry(files, ref, page);
        if (!entry?.content) return original;
        const name = entry.path.split('/').pop();
        return (
            `<p class="exe-preview-pdf-link"><a href="${escapeHtml(ref)}">` +
            `${escapeHtml(label)}: ${escapeHtml(name)}</a></p>`
        );
    };
    return html
        .replace(/<object\b[^>]*?\sdata=("[^"]+"|'[^']+')[^>]*>[\s\S]*?<\/object>/gi, replace)
        .replace(/<embed\b[^>]*?\ssrc=("[^"]+"|'[^']+')[^>]*>/gi, replace)
        .replace(/<iframe\b[^>]*?\ssrc=("[^"]+"|'[^']+')[^>]*>[\s\S]*?<\/iframe>/gi, replace);
}
