/**
 * A sandboxed document can't use the editor's blob: URLs. Give just this page's
 * blobs to its own port once, before the author HTML runs. The bootstrap never
 * runs in the editor or in the outer window of a detached preview.
 */
const pending = new WeakMap();

export function cancelPreviewDocument(frame) {
    pending.get(frame)?.();
}

export function loadPreviewDocument(frame, html, assets) {
    cancelPreviewDocument(frame);
    const sandbox = frame.getAttribute('sandbox');
    if (assets && (sandbox === null || /(?:^|\s)allow-same-origin(?:\s|$)/i.test(sandbox))) {
        throw new Error('Author content requires an opaque sandbox');
    }
    if (!assets) {
        frame.setAttribute('srcdoc', html);
        frame.removeAttribute('src');
        return;
    }

    // Replace src directly. Clearing it first navigates through about:blank on every page change.
    frame.removeAttribute('srcdoc');
    const owner = frame.ownerDocument.defaultView;
    const token = crypto.getRandomValues(new Uint32Array(4)).join('-');
    const cancel = () => {
        owner.removeEventListener('message', respond);
        pending.delete(frame);
    };
    const respond = event => {
        if (!event.source || event.source !== frame.contentWindow || event.origin !== 'null' ||
            event.data !== token || event.ports?.length !== 1) return;
        cancel();
        const [port] = event.ports;
        try {
            port.postMessage({ html, blobs: Array.from(assets.values(), item => item.blob) });
        } finally {
            port.close();
        }
    };
    pending.set(frame, cancel);
    owner.addEventListener('message', respond);
    // The exported runtime reads location.search. A data URL also renders its query as text.
    frame.src = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><body hidden><script>
    (() => {
        if (window.origin !== 'null' || parent === window) return;
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data: { html, blobs } }) => {
            port1.close();
            const urls = blobs.map(blob => URL.createObjectURL(blob));
            document.open();
            document.write(html.replace(/exe-preview-asset:(\\d+)/g, (original, i) => urls[i] || original));
            document.close();
            addEventListener('pagehide', () => urls.forEach(url => URL.revokeObjectURL(url)), { once: true });
        };
        parent.postMessage('${token}', '*', [port2]);
    })();
    </script>`) + '?exe-teacher=1';
}
