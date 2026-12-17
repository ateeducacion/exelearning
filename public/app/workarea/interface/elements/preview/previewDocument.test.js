import { afterEach, describe, expect, it, vi } from 'vitest';
import { cancelPreviewDocument, loadPreviewDocument } from './previewDocument.js';

describe('isolated preview document', () => {
    const html = '<video src="exe-preview-asset:0"></video><script>window.marker = true</script>';
    const blob = new Blob(['media'], { type: 'video/mp4' });
    const assets = new Map([['clip', { index: 0, blob }]]);
    const frame = () => {
        const iframe = document.createElement('iframe');
        iframe.setAttribute('sandbox', 'allow-scripts');
        return document.body.appendChild(iframe);
    };
    const ticket = iframe => decodeURIComponent(iframe.src).match(/parent.postMessage\('([^']+)'/)[1];
    const request = (iframe, data, port, init = {}) =>
        window.dispatchEvent(new MessageEvent('message', {
            source: iframe.contentWindow, origin: 'null', data, ports: [port], ...init,
        }));

    afterEach(() => {
        document.querySelectorAll('iframe').forEach(iframe => {
            cancelPreviewDocument(iframe);
            iframe.remove();
        });
    });

    it('serves the current frame and port only once, without embedding the author HTML in the loader', () => {
        const iframe = frame();
        const port = { postMessage: vi.fn(), close: vi.fn() };
        loadPreviewDocument(iframe, html, assets);
        expect(iframe.hasAttribute('srcdoc')).toBe(false);
        expect(iframe.src).toMatch(/^data:text\/html/);
        expect(new URL(iframe.src).searchParams.get('exe-teacher')).toBe('1');
        expect(decodeURIComponent(iframe.src)).not.toContain('window.marker');
        const id = ticket(iframe);
        request(iframe, id, port, { source: frame().contentWindow });
        request(iframe, id, port, { origin: 'https://example.org' });
        request(iframe, id, port, { ports: [] });
        request(iframe, 'other', port);
        expect(port.postMessage).not.toHaveBeenCalled();
        request(iframe, id, port);
        request(iframe, id, port);
        expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ html, blobs: [blob] });
        expect(port.close).toHaveBeenCalledOnce();
    });

    it('refuses author markup without an opaque sandbox, even on a text-only page', () => {
        const iframe = frame();
        iframe.removeAttribute('sandbox');
        expect(() => loadPreviewDocument(iframe, html, assets)).toThrow('opaque sandbox');
        iframe.setAttribute('sandbox', 'allow-scripts ALLOW-SAME-ORIGIN');
        expect(() => loadPreviewDocument(iframe, html, new Map())).toThrow('opaque sandbox');
        expect(iframe.hasAttribute('srcdoc')).toBe(false);
    });

    it('forgets pending media when the frame changes or closes', () => {
        const iframe = frame();
        const port = { postMessage: vi.fn(), close: vi.fn() };
        loadPreviewDocument(iframe, html, assets);
        const first = ticket(iframe);
        const remove = vi.spyOn(iframe, 'removeAttribute');
        loadPreviewDocument(iframe, html, assets);
        expect(remove).not.toHaveBeenCalledWith('src');
        const second = ticket(iframe);
        expect(first).not.toBe(second);
        request(iframe, first, port);
        cancelPreviewDocument(iframe);
        request(iframe, second, port);
        expect(port.postMessage).not.toHaveBeenCalled();
        loadPreviewDocument(iframe, '<p>new page</p>', new Map());
        request(iframe, ticket(iframe), port);
        expect(port.postMessage).toHaveBeenCalledWith({ html: '<p>new page</p>', blobs: [] });
        loadPreviewDocument(iframe, '<p>filtered</p>');
        expect(iframe.srcdoc).toBe('<p>filtered</p>');
        expect(iframe.hasAttribute('src')).toBe(false);
    });
});
