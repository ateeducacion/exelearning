import { Script } from 'node:vm';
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
    const ticket = iframe => decodeURIComponent(iframe.src).match(/\{ index, page \} : '([^']+)'/)[1];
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
        expect(iframe.src).not.toContain("'");
        expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
        expect(iframe.getAttribute('allow')).toContain("camera 'none'");
        const id = ticket(iframe);
        request(iframe, id, port, { source: frame().contentWindow });
        request(iframe, id, port, { origin: 'https://example.org' });
        request(iframe, id, port, { ports: [] });
        request(iframe, 'other', port);
        expect(port.postMessage).not.toHaveBeenCalled();
        request(iframe, id, port);
        request(iframe, id, port);
        expect(port.postMessage).toHaveBeenCalledExactlyOnceWith({ html, blobs: [blob], render: expect.any(String) });
        const { render } = port.postMessage.mock.calls[0][0];
        expect(render).not.toContain('window.marker');
        expect(iframe.src.length).toBeLessThan(2048);
        expect(() => new Script(render)).not.toThrow();
        expect(port.close).toHaveBeenCalledOnce();
    });

    it('serves only known nested sites on that page’s channel and closes it on replacement', () => {
        const iframe = frame();
        const port = { postMessage: vi.fn(), close: vi.fn() };
        const child = vi.fn(page => page === 'site/next.html' ? { html: 'Next', page, blobs: [] } : undefined);
        const entries = new Map(assets);
        entries.set('site/index.html', { index: 1, child });
        loadPreviewDocument(iframe, html, entries, { page: 'index.html', images: [['image.png', 0]] });
        request(iframe, ticket(iframe), port);
        const reply = { postMessage: vi.fn(), close: vi.fn() };
        const send = (index, page, ports = [reply]) => port.onmessage({ data: { index, page }, ports });
        send('1', 'site/next.html');
        send(1, 'site/next.html', []);
        send(0, 'site/next.html');
        expect(child).not.toHaveBeenCalled();
        send(1, 'missing.html');
        expect(reply.postMessage).not.toHaveBeenCalled();
        send(1, 'site/next.html');
        expect(reply.postMessage).toHaveBeenCalledExactlyOnceWith({
            html: 'Next', page: 'site/next.html', blobs: [blob], images: [['image.png', 0]], render: expect.any(String),
        });
        expect(reply.close).toHaveBeenCalledTimes(3);
        expect(port.close).not.toHaveBeenCalled();
        loadPreviewDocument(iframe, html, assets);
        expect(port.onmessage).toBeNull();
        expect(port.close).toHaveBeenCalledOnce();
    });

    it('closes the channel when the browser cannot clone a page', () => {
        const iframe = frame();
        const port = { postMessage: vi.fn(() => { throw new Error('unavailable'); }), close: vi.fn() };
        const listener = vi.spyOn(window, 'addEventListener');
        loadPreviewDocument(iframe, html, assets);
        const respond = listener.mock.calls.find(([type]) => type === 'message')[1];
        listener.mockRestore();
        expect(() => respond({ source: iframe.contentWindow, origin: 'null', data: ticket(iframe), ports: [port] })).toThrow('unavailable');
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
        expect(port.postMessage).toHaveBeenCalledWith({ html: '<p>new page</p>', blobs: [], render: expect.any(String) });
        expect(() => loadPreviewDocument(iframe, '<p>unsafe</p>')).toThrow('opaque sandbox');
        expect(iframe.hasAttribute('srcdoc')).toBe(false);
    });
});
