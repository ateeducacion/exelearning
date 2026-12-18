// SPDX-License-Identifier: AGPL-3.0-or-later OR GPL-3.0-or-later

/** A package cannot open windows. A host may accept a web link from its focused frame. */
const LINK_PORT = 'exe-link-port';

export function receiveLinkPort(win: Window): void {
    let port: MessagePort | undefined;
    win.addEventListener('message', event => {
        if (event.source !== win.parent || event.data !== LINK_PORT || event.ports.length !== 1) return;
        port?.close();
        port = event.ports[0];
    });
    win.addEventListener('click', event => {
        if (!port || !event.isTrusted || event.defaultPrevented) return;
        const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href]');
        if (typeof link?.target !== 'string' || link.hasAttribute('download')) return;
        if (link.target.toLowerCase() !== '_blank' && !event.ctrlKey && !event.metaKey) return;
        if (!/^https?:$/.test(link.protocol)) return;
        event.preventDefault();
        port.postMessage(link.href);
    });
}

export function offerLinkPort(frame?: HTMLIFrameElement): MessagePort | undefined {
    if (
        !frame?.sandbox?.contains('allow-scripts') ||
        frame.sandbox.contains('allow-popups') ||
        frame.sandbox.contains('allow-same-origin') ||
        !frame.contentWindow
    )
        return;
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => {
        // Anyone in the package can send a message. Check focus and activation in the host.
        const doc = frame.ownerDocument;
        const host = doc.defaultView;
        if (doc.activeElement !== frame || !host?.navigator.userActivation?.isActive || typeof data !== 'string')
            return;
        let url: URL;
        try {
            url = new URL(data);
        } catch {
            return;
        }
        if (!/^https?:$/.test(url.protocol) || url.username || url.password) return;
        host.open(url.href, '_blank', 'noopener,noreferrer');
    };
    frame.contentWindow.postMessage(LINK_PORT, '*', [port2]);
    return port1;
}
