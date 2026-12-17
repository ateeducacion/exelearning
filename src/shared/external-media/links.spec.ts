import { describe, expect, it } from 'bun:test';
import { offerLinkPort, receiveLinkPort } from './links';

describe('external links in an opaque viewer', () => {
    it('forwards only a real new-window link through a port offered by the parent', () => {
        const events: Record<string, (event: unknown) => void> = {};
        const win = {
            parent: {},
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
        const link = { href: 'https://example.org/', target: '_blank', protocol: 'https:', hasAttribute: () => false };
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
        const port = offerLinkPort(frame)!;
        const send = (data: unknown) => port.onmessage?.(new MessageEvent('message', { data }));
        try {
            const url = 'https://example.org/resource';
            send(url);
            doc.activeElement = frame;
            send(url);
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
            send(url);
            expect(opened).toEqual([[url, '_blank', 'noopener,noreferrer']]);
        } finally {
            remote?.close();
            port.close();
        }
    });
});
