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
        vi.useRealTimers();
        document.querySelectorAll('iframe').forEach(iframe => {
            cancelPreviewDocument(iframe);
            iframe.remove();
        });
    });

    it('only accepts identifiers of media links prepared for this document', () => {
        const iframe = frame();
        const onLink = vi.fn();
        const port = { postMessage: vi.fn(), close: vi.fn() };
        const items = new Map(assets);
        items.set('music', { index: 1, blob, href: '../content/resources/audio.m4a' });
        loadPreviewDocument(iframe, html, items, { storage: {}, onLink });
        request(iframe, ticket(iframe), port);
        for (const asset of [0, -1, 2, '1', 1]) port.onmessage({ data: { asset }, ports: [] });
        expect(onLink).toHaveBeenCalledExactlyOnceWith('../content/resources/audio.m4a');
        cancelPreviewDocument(iframe);
    });

    it('serves the current frame and port only once, without embedding the author HTML in the loader', () => {
        const iframe = frame();
        const port = { postMessage: vi.fn(), close: vi.fn() };
        loadPreviewDocument(iframe, html, assets, { teacher: true });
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

    it('changes page without a new entry in the browser history', () => {
        const iframe = frame();
        loadPreviewDocument(iframe, html, assets);
        const first = iframe.src;
        const replace = vi.fn();
        const contentWindow = vi.spyOn(iframe, 'contentWindow', 'get').mockReturnValue({ location: { replace } });
        loadPreviewDocument(iframe, html, assets);
        expect(iframe.src).toBe(first);
        expect(replace).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^data:text\/html/));
        // A frame taken out of the page has no window yet.
        contentWindow.mockReturnValue(null);
        loadPreviewDocument(iframe, html, assets);
        expect(iframe.src).not.toBe(first);
        cancelPreviewDocument(iframe);
        contentWindow.mockRestore();
    });

    it('only lets the host select teacher mode', () => {
        const iframe = frame();
        loadPreviewDocument(iframe, html, assets, { url: new URL('https://example.org/?exe-teacher=1&q=word') });
        expect(new URL(iframe.src).search).toBe('?q=word');
    });

    it('expires the first handshake and retries with a new ticket, ignoring the old reply', () => {
        vi.useFakeTimers();
        const iframe = frame();
        const port = { postMessage: vi.fn(), close: vi.fn() };
        loadPreviewDocument(iframe, html, assets, { retryLabel: 'Retry loading' });
        const old = ticket(iframe);
        vi.advanceTimersByTime(15000);
        const retry = iframe.previousElementSibling;
        expect(retry?.textContent).toBe('Retry loading');
        request(iframe, old, port);
        retry.click();
        expect(retry.isConnected).toBe(false);
        expect(ticket(iframe)).not.toBe(old);
        request(iframe, old, port);
        expect(port.postMessage).not.toHaveBeenCalled();
        request(iframe, ticket(iframe), port);
        expect(port.postMessage).toHaveBeenCalledOnce();
        vi.advanceTimersByTime(15000);
        expect(iframe.previousElementSibling).toBeNull();
    });

    it('cancels the timer or the retry when the frame closes or navigates', () => {
        vi.useFakeTimers();
        const iframe = frame();
        loadPreviewDocument(iframe, html, assets);
        vi.advanceTimersByTime(10000);
        loadPreviewDocument(iframe, html, assets);
        vi.advanceTimersByTime(5000);
        expect(iframe.previousElementSibling).toBeNull();
        cancelPreviewDocument(iframe);
        vi.advanceTimersByTime(15000);
        expect(iframe.previousElementSibling).toBeNull();
        loadPreviewDocument(iframe, html, assets);
        vi.advanceTimersByTime(15000);
        cancelPreviewDocument(iframe);
        expect(iframe.previousElementSibling).toBeNull();
    });

    it('restores progress only on the active viewer channel, even when reusing the iframe', () => {
        const iframe = frame();
        const storage = {};
        const onLink = vi.fn(() => storage.value);
        const open = viewer => {
            const port = { postMessage: vi.fn(), close: vi.fn() };
            loadPreviewDocument(iframe, html, assets, { storage: viewer, onLink });
            request(iframe, ticket(iframe), port);
            return port;
        };
        const first = open(storage);
        first.onmessage({ data: '[{"k":"v"},{}]', ports: [] });
        first.onmessage({ data: { href: 'next.html' }, ports: [{}] });
        expect(onLink).not.toHaveBeenCalled();
        first.onmessage({ data: { href: 'next.html' }, ports: [] });
        expect(onLink).toHaveBeenCalledExactlyOnceWith('next.html');
        expect(onLink).toHaveReturnedWith('[{"k":"v"},{}]');
        const second = open(storage);
        expect(first.onmessage).toBeNull();
        expect(second.postMessage.mock.calls[0][0].state).toBe('[{"k":"v"},{}]');
        expect(open({}).postMessage.mock.calls[0][0].state).toBe('');
    });

    it('serves only known nested sites on that page’s channel and closes it on replacement', () => {
        const iframe = frame();
        const port = { postMessage: vi.fn(), close: vi.fn() };
        vi.useFakeTimers();
        const child = vi.fn(page => page === 'site/next.html' ? { html: 'Next', page, blobs: [] } : undefined);
        const entries = new Map(assets);
        entries.set('site/index.html', { index: 1, child });
        loadPreviewDocument(iframe, html, entries, { page: 'index.html', images: [['image.png', 0]] });
        request(iframe, ticket(iframe), port);
        const reply = { postMessage: vi.fn(), close: vi.fn() };
        const send = (index, page, ports = [reply]) => port.onmessage({ data: { index, page }, ports });
        vi.advanceTimersByTime(60000);
        expect(iframe.previousElementSibling).toBeNull();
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

    it('lets the course go fullscreen in the form every engine accepts for a document without an origin', () => {
        const iframe = frame();
        loadPreviewDocument(iframe, html, assets);
        // A bare `fullscreen` names the origin of the address, which a data: document does not have.
        expect(iframe.getAttribute('allow')).toMatch(/; fullscreen \*$/);
    });

    describe('inside the frame', () => {
        const image = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
        const icon = new Blob(['icon'], { type: 'image/svg+xml' });
        const photo = new Blob(['photo'], { type: 'image/png' });
        const images = [['idevices/map/pin.svg', 0], ['content/resources/dice #1.png', 1]];
        let channel;
        let observe;

        // The frame's own script, run on this document in place of the frame's.
        function write(markup, page, state) {
            const iframe = frame();
            const port = { postMessage: vi.fn(), close: vi.fn() };
            const files = new Map([[icon, { index: 0, blob: icon }], [photo, { index: 1, blob: photo }]]);
            loadPreviewDocument(iframe, markup, files);
            request(iframe, ticket(iframe), port);
            channel = { postMessage: vi.fn(), close: vi.fn() };
            vi.spyOn(document, 'currentScript', 'get').mockReturnValue({
                payload: { ...port.postMessage.mock.calls[0][0], images, page, state, channel },
            });
            vi.spyOn(document, 'open').mockImplementation(() => {});
            vi.spyOn(document, 'close').mockImplementation(() => {});
            vi.spyOn(document, 'write').mockImplementation(text => document.body.insertAdjacentHTML('beforeend', text));
            const minted = file => `blob:null/${file === icon ? 'icon' : 'photo'}`;
            vi.spyOn(URL, 'createObjectURL').mockImplementation(minted);
            vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
            observe = vi.spyOn(MutationObserver.prototype, 'observe');
            new Script(port.postMessage.mock.calls[0][0].render).runInThisContext();
        }
        const settled = () => new Promise(resolve => setTimeout(resolve));

        afterEach(() => {
            window.dispatchEvent(new Event('pagehide'));
            observe.mock.contexts.forEach(observer => observer.disconnect());
            vi.restoreAllMocks();
            Object.defineProperty(HTMLImageElement.prototype, 'src', image);
            delete HTMLImageElement.prototype.setAttribute;
            delete window.__exeNavigate;
            delete window.__exeStorage;
            document.body.replaceChildren();
        });

        it('resolves a packaged image named in a style that a script sets while the page runs', async () => {
            write('<p id="marker"></p><img id="still" src="exe-preview-asset:1">', 'html/game.html');
            expect(document.getElementById('still').getAttribute('src')).toBe('blob:null/photo');
            const marker = document.getElementById('marker');
            marker.style.backgroundImage = 'url(../idevices/map/pin.svg)';
            await settled();
            expect(marker.style.backgroundImage).toBe('url("blob:null/icon")');
            const other = "url(https://example.org/a.png), url( '../missing.png' ), url(data:image/png;base64,AA==)";
            const dice = "url('../content/resources/dice%20%231.png#face')";
            marker.setAttribute('style', `background: ${dice} no-repeat, ${other}; color: red`);
            await settled();
            expect(marker.getAttribute('style')).toBe(
                `background: url("blob:null/photo#face") no-repeat, ${other}; color: red`,
            );
            marker.setAttribute('style', 'color: blue');
            await settled();
            expect(marker.getAttribute('style')).toBe('color: blue');
        });

        it('names one of its own images by its package path when a link asks the host to open it', () => {
            write('<img src="exe-preview-asset:1">', 'html/game.html', '');
            window.__exeNavigate('next.html#part');
            window.__exeNavigate('blob:null/photo');
            // Not an image this page was given: the host could not tell which file it is.
            window.__exeNavigate('blob:null/other');
            expect(channel.postMessage.mock.calls).toEqual([
                [{ href: 'next.html#part' }], [{ href: '../content/resources/dice%20%231.png' }],
            ]);
        });
    });
});
