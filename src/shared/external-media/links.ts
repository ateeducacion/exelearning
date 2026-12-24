// SPDX-License-Identifier: AGPL-3.0-or-later OR GPL-3.0-or-later

/** A package cannot open windows. A host may accept a link from its focused frame. */
const LINK_PORT = 'exe-link-port';
const DOWNLOAD = 'exe-download-elpx';

export type DownloadButton = (frame: HTMLIFrameElement) => HTMLElement | null;
/** A mail or phone link opens an application, which a sandboxed frame cannot do either. */
const LINK_PROTOCOL = /^(?:https?|mailto|tel):$/;

export function openExternalLink(host: Window, href: string, base?: string): void {
    let url: URL;
    try {
        url = new URL(href, base);
    } catch {
        return;
    }
    if (!LINK_PROTOCOL.test(url.protocol) || url.username || url.password) return;
    host.open(url.href, '_blank', 'noopener,noreferrer');
}

export function receiveLinkPort(win: Window): void {
    let port: MessagePort | undefined;
    win.addEventListener('message', event => {
        if (event.source !== win.parent || event.data !== LINK_PORT || event.ports.length !== 1) return;
        port?.close();
        port = event.ports[0];
        // A window a script opens is refused as a link's is, and is asked for the same way.
        win.open = (href?: string | URL) => {
            port?.postMessage(`${href}`);
            return null;
        };
        // Replace the exporter only when the parent explicitly offers its own download button.
        const page = win as Window & { downloadElpx?: () => void };
        port.onmessage = ({ data }) => {
            if (data === DOWNLOAD && typeof page.downloadElpx === 'function') {
                page.downloadElpx = () => port?.postMessage(DOWNLOAD);
            }
        };
    });
    win.addEventListener('click', event => {
        if (!port || !event.isTrusted || event.defaultPrevented) return;
        const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href]');
        if (typeof link?.target !== 'string' || link.hasAttribute('download')) return;
        if (!LINK_PROTOCOL.test(link.protocol)) return;
        // Another site would take the place of the course, where it lets itself be framed at all.
        // A page without an origin has the same one as a mail link: 'null'.
        const outside = !link.protocol.startsWith('http') || link.origin !== win.location.origin;
        const leaves = outside && /^(?:_self|_parent|_top)?$/i.test(link.target);
        if (!leaves && link.target.toLowerCase() !== '_blank' && !event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        port.postMessage(link.href);
    });
}

export function offerLinkPort(frame?: HTMLIFrameElement, download?: DownloadButton): MessagePort | undefined {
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
        if (data === DOWNLOAD) {
            download?.(frame)?.click();
            return;
        }
        openExternalLink(host, data);
    };
    frame.contentWindow.postMessage(LINK_PORT, '*', [port2]);
    if (download?.(frame)) port1.postMessage(DOWNLOAD);
    return port1;
}
