/**
 * Each opaque document creates its own object URLs. The bootstrap receives one
 * page before author scripts run. Only embedded websites can request more pages.
 */
export const PREVIEW_SANDBOX = 'allow-scripts allow-forms allow-downloads allow-presentation';

/**
 * Source of a function for the scripts that follow links in the opaque document: the address
 * to follow for a click that a script of the page cancelled, or nothing.
 *
 * A theme that closes its menu on a narrow screen cancels the click and assigns the location,
 * which a document without an address cannot resolve. So a cancelled click on a link to a page
 * is still followed, with the menu closed for a link of the menu, which is the address such a
 * theme assigns. Only a click on the link itself, as in those themes: one on the button a menu
 * link holds unfolds its submenu.
 */
const cancelledPageLink = String.raw`(event, link, href) =>
    event.target === link && /^(?!\/\/)[^:?#]*\.x?html?(?:[?#]|$)/i.test(href)
        ? (link.closest('#siteNav') && window.$exeExport?.setUrlParam?.(href, 'nav', 'false')) || href
        : ''`;

// Runs in the opaque document. The parent resolves links against the current package.
// A cancelled click is followed only where the shared rule gives it an address.
export const previewLinks = (editor, openExternal = true) => `<script>
if (${editor}) window.addEventListener('hashchange', () => window.__exeNavigate(location.hash || '#'));
document.addEventListener('click', event => {
    const link = event.target.closest('a[href]');
    let href = link?.getAttribute('href');
    if (!href || /^(#|data:|javascript:)/i.test(href)) return;
    if (event.defaultPrevented && !(href = (${cancelledPageLink})(event, link, href))) return;
    // The sandbox opens no window. The reader opens a packaged file that a link wants in a new one,
    // unless the browser is to download it, which the sandbox allows.
    if (/^blob:/i.test(href) && (link.hasAttribute('download') || !/^_blank$/i.test(link.target))) return;
    if (${editor}) {
        if (/^(mailto:|tel:)/i.test(href)) return;
        if (/^(?:https?:)?\\/\\//i.test(href)) {
            link.setAttribute('target', '_blank');
            link.setAttribute('rel', 'noopener noreferrer external');
            return;
        }
    }
    if (!${openExternal} && /^(?:https?:|\\/\\/)/i.test(href)) return event.stopPropagation();
    event.preventDefault();
    window.__exeNavigate(href);
});
</script>`;

const pending = new WeakMap();

export function cancelPreviewDocument(frame) {
    pending.get(frame)?.();
}

export function loadPreviewDocument(frame, html, assets, options = {}) {
    const { page, images, url, teacher, retryLabel, storage } = options;
    cancelPreviewDocument(frame);
    const sandbox = frame.getAttribute('sandbox');
    if (!assets || !sandbox || sandbox.split(/\s+/).some(token => !PREVIEW_SANDBOX.split(' ').includes(token))) {
        throw new Error('Author content requires an opaque sandbox');
    }

    // Replace src directly. Clearing it first navigates through about:blank on every page change.
    frame.setAttribute('referrerpolicy', 'no-referrer');
    // Fullscreen takes the star: a bare token names the origin of the address, and a data: document has
    // none. Chromium grants it either way, Firefox and Safari only like this.
    frame.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'; fullscreen *");
    frame.removeAttribute('srcdoc');
    const owner = frame.ownerDocument.defaultView;
    const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
    // Bound only the bootstrap. Embedded sites can request pages for the life of the document.
    const timer = owner.setTimeout(() => {
        cancel();
        frame.src = 'about:blank';
        const retry = frame.ownerDocument.createElement('button');
        retry.type = 'button';
        retry.textContent = retryLabel || 'Preview failed to load. Try again.';
        retry.onclick = () => loadPreviewDocument(frame, html, assets, options);
        const display = frame.style.display;
        frame.style.display = 'none';
        frame.before(retry);
        pending.set(frame, () => {
            pending.delete(frame);
            retry.onclick = null;
            retry.remove();
            frame.style.display = display;
        });
    }, 15000);
    const cancel = () => {
        owner.clearTimeout(timer);
        owner.removeEventListener('message', respond);
        pending.delete(frame);
    };
    const respond = event => {
        if (!event.source || event.source !== frame.contentWindow || event.origin !== 'null' ||
            event.data !== token || event.ports?.length !== 1) return;
        cancel();
        const [port] = event.ports;
        const entries = Array.from(assets.values());
        const blobs = entries.map(item => item.blob ?? null);
        let receive;
        try {
            receive = options.onPage?.();
            port.postMessage({ html, blobs, page, images, render, state: storage && (storage.value ?? ''), listen: receive ? true : undefined });
            html = null; // The retry no longer needs the inlined document.
        } catch (error) {
            port.close();
            throw error;
        }
        if (!storage && !blobs.includes(null)) return port.close();

        // Only the active page can update this viewer's state or request a known embedded page.
        pending.set(frame, () => {
            pending.delete(frame);
            port.onmessage = null;
            port.close();
        });
        port.onmessage = ({ data, ports }) => {
            if (storage && typeof data === 'string') {
                storage.value = data;
                return;
            }
            // The same port delivers all writes from the click before replacing the page.
            if (!ports.length && typeof data?.href === 'string') return options.onLink?.(data.href);
            if (!ports.length && Number.isInteger(data?.asset)) {
                const href = entries[data.asset]?.href;
                if (href) options.onLink?.(href);
                return;
            }
            if (!ports.length && data?.message !== undefined) return receive?.(data.message);
            if (ports.length !== 1 || !Number.isInteger(data?.index)) return;
            try {
                const child = entries[data.index]?.child?.(data.page);
                if (!child) return;
                const names = images?.map(([name, index]) => [name, child.blobs.push(blobs[index]) - 1]);
                ports[0].postMessage({ ...child, images: names, render });
            } finally {
                ports[0].close();
            }
        };
    };
    pending.set(frame, cancel);
    owner.addEventListener('message', respond);
    // Only the host can select teacher mode. A course link can only forward reader state.
    const params = new URLSearchParams();
    if (teacher === true) params.set('exe-teacher', '1');
    for (const key of ['q', 'nav', 'exe-presentation']) {
        if (url?.searchParams.has(key)) params.set(key, url.searchParams.get(key));
    }
    const src = 'data:text/html;charset=utf-8,' + encodeURIComponent(String.raw`<!doctype html><body hidden><script>
    (() => {
        if (window.origin !== 'null' || parent === window) return;
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => {
            port1.onmessage = null;
            if (data.state === undefined && !data.blobs.includes(null)) port1.close();
            const script = document.createElement('script');
            script.payload = { ...data, channel: port1 };
            script.textContent = data.render;
            document.body.appendChild(script);
        };
        const params = new URLSearchParams(location.search);
        const index = Number(params.get('frame'));
        const page = params.get('page') ?? undefined;
        parent.postMessage(params.has('frame') ? { index, page } : '${token}', '*', [port2]);
    })();
    </script>`).replaceAll("'", '%27') + '?' + params + (url?.hash ?? '');
    // Later pages replace the first: a new src would add a history entry whose bootstrap has
    // already been used, so Back would leave the frame empty.
    try {
        if (frame.src.startsWith('data:')) return frame.contentWindow.location.replace(src);
    } catch {
        // No window to navigate: a frame out of the page takes the address when it is put back.
    }
    frame.src = src;
}

// Keep the loader URL small and independent of page size. Only the opaque frame runs this
// fixed source. The document and media cross the port as data, outside the script text.
const render = String.raw`(() => {
    const { html, blobs, images, page, channel, state, listen } = document.currentScript.payload;
    document.open();
    if (state !== undefined) {
        window.__exeStorage = { state, save: value => channel.postMessage(value) };
        if (listen) window.__exePostMessage = message => channel.postMessage({ message });
        window.__exeNavigate = href => {
            if (!/^blob:/i.test(href)) return channel.postMessage({ href });
            // The host knows a packaged image by its path. An address minted here means nothing to it.
            const asset = urls.indexOf(href.split('#')[0]);
            if (asset < 0) return;
            const name = images?.find(([, i]) => i === asset)?.[0];
            if (!name) return channel.postMessage({ asset });
            channel.postMessage({
                href: '../'.repeat(page.split('/').length - 1) + encodeURIComponent(name).replaceAll('%2F', '/'),
            });
        };
    }
    const urls = [];
    const url = i => urls[i] ??= blobs[i] instanceof Blob
        ? URL.createObjectURL(blobs[i]) : location.href.split('?')[0] + '?frame=' + i;
    // Each nested document must mint URLs in its own opaque origin.
    if (blobs.includes(null)) {
        addEventListener('message', event => {
            const i = event.data?.index;
            if (event.origin !== 'null' || !Number.isInteger(i) || blobs[i] !== null || event.ports.length !== 1) return;
            const child = [...document.querySelectorAll('iframe')].find(f => f.contentWindow === event.source);
            if (child && child.src === urls[i]) channel.postMessage(event.data, event.ports);
        });
    }
    function relative(value) {
        if (typeof value !== 'string' || /^(?:[a-z][a-z0-9+.-]*:|\/|#|\?)/i.test(value)) return;
        try {
            const ref = new URL(value, 'https://preview.invalid/' + page);
            if (ref.origin === 'https://preview.invalid') return { path: decodeURIComponent(ref.pathname.slice(1)), hash: ref.hash };
        } catch {}
    }
    if (new URLSearchParams(location.search).has('frame')) {
        addEventListener('click', event => {
            const ref = relative(event.target.closest('a')?.getAttribute('href'));
            if (event.defaultPrevented || !ref || !/\.x?html?$/i.test(ref.path)) return;
            const next = new URL(location.href);
            next.searchParams.set('page', ref.path);
            next.hash = ref.hash;
            event.preventDefault();
            location.assign(next);
        });
    }
    // Game and author scripts also build image names at run time.
    if (images?.length) {
        const paths = new Map(images);
        const resolve = value => {
            const ref = relative(value);
            return ref && paths.has(ref.path) ? url(paths.get(ref.path)) + ref.hash : value;
        };
        const proto = HTMLImageElement.prototype;
        const src = Object.getOwnPropertyDescriptor(proto, 'src');
        Object.defineProperty(proto, 'src', { ...src, set(value) { src.set.call(this, resolve(value)); } });
        const set = proto.setAttribute;
        proto.setAttribute = function(key, value) {
            return set.call(this, key, /^src$/i.test(key) ? resolve(value) : value);
        };
        // They also name images in the styles they set: a map's markers, the faces of a dice.
        // ponytail: only a style set on an element already in the page. Watch childList as well
        // if a game styles an element before it inserts it.
        new MutationObserver(records => {
            for (const target of new Set(records.map(record => record.target))) {
                const style = target.getAttribute('style');
                const next = style?.replace(/url\(\s*(["']?)(.*?)\1\s*\)/g, (all, quote, ref) => {
                    const to = resolve(ref);
                    return to === ref ? all : 'url("' + to + '")';
                });
                if (next !== style) target.setAttribute('style', next);
            }
        }).observe(document, { attributes: true, attributeFilter: ['style'], subtree: true });
    }
    document.write(html.replace(/exe-preview-asset:(\d+)/g, (original, i) => Object.hasOwn(blobs, i) ? url(i) : original));
    document.close();
    addEventListener('pagehide', () => { channel.close(); urls.forEach(u => URL.revokeObjectURL(u)); }, { once: true });
})();`;
