import { describe, expect, it } from 'bun:test';
import { offerLinkPort, openExternalLink, receiveLinkPort } from './links';

describe('external links in an opaque viewer', () => {
    it('allows a protocol-relative address with a reader base, never credentials', () => {
        const opened: string[] = [];
        const host = { open: (href: string) => opened.push(href) } as unknown as Window;
        openExternalLink(host, '//example.org/');
        openExternalLink(host, '//user@example.org/', 'https://reader.example/');
        openExternalLink(host, '//example.org/', 'https://reader.example/');
        expect(opened).toEqual(['https://example.org/']);
    });

    it('forwards only a real new-window link through a port offered by the parent', () => {
        const events: Record<string, (event: unknown) => void> = {};
        const win = {
            parent: {},
            location: { origin: 'https://lms.example' },
            addEventListener(type: string, fn: (event: unknown) => void) {
                events[type] = fn;
            },
        };
        receiveLinkPort(win as unknown as Window);
        const sent: string[] = [];
        let closed = 0;
        const port = {
            postMessage: (url: string) => sent.push(url),
            close: () => {
                closed++;
            },
        };
        const offer = { source: win.parent, data: 'exe-link-port', ports: [port] };
        const link = {
            href: 'https://lms.example/page.html',
            origin: 'https://lms.example',
            target: '_blank',
            protocol: 'https:',
            hasAttribute: () => false,
        };
        let prevented = 0;
        const click = {
            isTrusted: true,
            target: { closest: () => link },
            preventDefault: () => {
                prevented++;
            },
        };
        events.message({ ...offer, source: {} });
        events.message({ ...offer, data: 'other' });
        events.message({ ...offer, ports: [] });
        events.click(click);
        events.message(offer);
        events.message(offer);
        expect(closed).toBe(1);
        events.click({ ...click, defaultPrevented: true });
        events.click({ ...click, isTrusted: false });
        events.click({ ...click, target: null });
        events.click({ ...click, target: { closest: () => ({ ...link, hasAttribute: () => true }) } });
        events.click({ ...click, target: { closest: () => ({ ...link, protocol: 'data:' }) } });
        expect(sent).toHaveLength(0);
        events.click(click);
        link.target = '';
        events.click(click);
        events.click({ ...click, metaKey: true });
        expect(sent).toEqual([link.href, link.href]);
        expect(prevented).toBe(2);
        // Another site opens apart, unless the author aimed it at a frame of the page.
        Object.assign(link, { href: 'https://example.org/', origin: 'https://example.org', target: 'inner' });
        events.click(click);
        expect(sent).toHaveLength(2);
        for (const target of ['', '_top']) events.click({ ...click, target: { closest: () => ({ ...link, target }) } });
        expect(sent.splice(2)).toEqual([link.href, link.href]);
        // The frame cannot leave for a mail client or a phone, whatever the target.
        for (const href of ['mailto:a@example.org', 'tel:+34900']) {
            Object.assign(link, { href, origin: 'null', target: '', protocol: href.slice(0, href.indexOf(':') + 1) });
            events.click(click);
        }
        expect(sent.slice(2)).toEqual(['mailto:a@example.org', 'tel:+34900']);
        expect(prevented).toBe(6);
        // A page of the editor preview has no origin either.
        win.location.origin = 'null';
        events.click(click);
        expect(sent.slice(4)).toEqual(['tel:+34900']);
    });

    /** A lightbox opens an address it cannot show, and a game the link of a point, with `window.open`. */
    it('asks the host for a window a script of the package opens, once there is a host to ask', () => {
        const events: Record<string, (event: unknown) => void> = {};
        const native = () => null;
        const win = {
            parent: {},
            open: native as (href?: string | URL) => unknown,
            addEventListener(type: string, fn: (event: unknown) => void) {
                events[type] = fn;
            },
        };
        receiveLinkPort(win as unknown as Window);
        expect(win.open).toBe(native);
        const sent: string[] = [];
        const port = { postMessage: (url: string) => sent.push(url), close() {} };
        events.message({ source: win.parent, data: 'exe-link-port', ports: [port] });

        expect(win.open('https://dai.ly/xc7eaxq')).toBeNull();
        expect(win.open(new URL('https://example.org/map'))).toBeNull();
        expect(sent).toEqual(['https://dai.ly/xc7eaxq', 'https://example.org/map']);
    });

    it('uses the existing course download until the host offers the original', () => {
        let receive!: (event: unknown) => void;
        let rebuilds = 0;
        const win = {
            parent: {},
            addEventListener(type: string, handler: typeof receive) {
                if (type === 'message') receive = handler;
            },
            downloadElpx: () => {
                rebuilds++;
            },
        };
        receiveLinkPort(win as unknown as Window);
        const sent: string[] = [];
        const port = { postMessage: (data: string) => sent.push(data) } as unknown as MessagePort;
        receive({ source: win.parent, data: 'exe-link-port', ports: [port] });
        win.downloadElpx();
        port.onmessage?.(new MessageEvent('message', { data: 'exe-download-elpx' }));
        win.downloadElpx();
        expect(rebuilds).toBe(1);
        expect(sent).toEqual(['exe-download-elpx']);
    });

    it('checks activation, frame focus and the URL independently in the host', () => {
        const opened: string[][] = [];
        const userActivation = { isActive: false };
        const host = { navigator: { userActivation }, open: (...args: string[]) => opened.push(args) };
        const doc = { activeElement: null as unknown, defaultView: host };
        let remote: MessagePort | undefined;
        const flags = new Set<string>();
        const frame = {
            sandbox: { contains: (token: string) => flags.has(token) },
            ownerDocument: doc,
            contentWindow: {
                postMessage: (name: string, target: string, ports: MessagePort[]) => {
                    expect([name, target]).toEqual(['exe-link-port', '*']);
                    [remote] = ports;
                },
            },
        } as unknown as HTMLIFrameElement;
        expect(offerLinkPort()).toBeUndefined();
        expect(offerLinkPort(frame)).toBeUndefined();
        flags.add('allow-scripts');
        for (const token of ['allow-popups', 'allow-same-origin']) {
            flags.add(token);
            expect(offerLinkPort(frame)).toBeUndefined();
            flags.delete(token);
        }
        let clicks = 0;
        const button = { click: () => clicks++ } as unknown as HTMLElement;
        let enabled = true;
        const port = offerLinkPort(frame, () => (enabled ? button : null))!;
        const send = (data: unknown) => port.onmessage?.(new MessageEvent('message', { data }));
        try {
            const url = 'https://example.org/resource';
            send(url);
            send('exe-download-elpx');
            doc.activeElement = frame;
            send(url);
            send('exe-download-elpx');
            userActivation.isActive = true;
            for (const value of [
                null,
                1,
                {},
                '/local',
                'blob:null/one',
                'data:text/plain,x',
                'file:///path',
                'https://user@example.com/',
            ])
                send(value);
            expect(opened).toHaveLength(0);
            expect(clicks).toBe(0);
            send('exe-download-elpx');
            enabled = false;
            send('exe-download-elpx');
            expect(clicks).toBe(1);
            send(url);
            expect(opened).toEqual([[url, '_blank', 'noopener,noreferrer']]);
            send('mailto:a@example.org');
            send('tel:+34900');
            expect(opened.slice(1).map(([href]) => href)).toEqual(['mailto:a@example.org', 'tel:+34900']);
        } finally {
            remote?.close();
            port.close();
        }
    });
});
