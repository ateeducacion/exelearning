/**
 * Host bundle entry: what runs on the trusted page that frames the content.
 *
 * Wiring only. The lifecycle is `media/media-host`, the surface `media/panel`, and what
 * may be shown `host/url-policy`.
 *
 * A host attaches an explicit frame or observes its own package selector.
 * Only these frames can request media from the trusted page.
 *
 * `deferProviderFrames` is for a host that has the content document as text before it
 * serves it (`host/defer-frames`). A host that only frames a document has no use for it.
 */
import { deferProviderFrames } from './host/defer-frames';
import type { EmbedPolicy } from './host/url-policy';
import type { DownloadButton } from './links';
import { attachMediaHost, type AttachedMediaHost } from './media/media-host';

export interface AttachOptions {
    /**
     * Where to show what has no place of its own in the content: notices, an address the
     * content named, and any video when `inline` is off or the content is from before
     * videos had places. Without a container the panel floats in a corner of the page.
     */
    panel?: unknown;
    /**
     * Keep provider video in its own place within this frame: an ordinary embed in its box,
     * and a video an iDevice drives in the iDevice's video area.
     */
    inline?: boolean;
    /** Return the enabled original-file button belonging to this frame, if any. */
    download?: DownloadButton;
    /** Translations for the panel's own strings, keyed by the English source. */
    strings?: Record<string, string>;
    /** What this host shows. Absent: every registry provider, and any unrelated https embed. */
    policy?: EmbedPolicy;
}

export interface HostFrame {
    contentWindow?: unknown;
    addEventListener?(type: string, listener: () => void): void;
    removeEventListener?(type: string, listener: () => void): void;
}

export interface HostWindow {
    document: Document;
    location?: { origin?: string };
    addEventListener(type: string, listener: (event: unknown) => void): void;
    removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export function attach(win: HostWindow, iframe: HostFrame, options: AttachOptions = {}): AttachedMediaHost {
    const globals = win as unknown as { MessageChannel: new () => never; _?: (key: string) => string };
    return attachMediaHost({
        contentWindow: iframe.contentWindow as never,
        doc: win.document as never,
        win: win as never,
        origin: win.location?.origin ?? '',
        // The host's own strings first, then the page's i18n if it has one; the key itself
        // is a serviceable fallback and beats shipping a second translation table.
        translate: key => options.strings?.[key] ?? globals._?.(key) ?? key,
        createChannel: () => new globals.MessageChannel() as never,
        // `load` on the frame is how a document that left without a word is noticed.
        frame: iframe.addEventListener && iframe.removeEventListener ? (iframe as never) : undefined,
        panel: options.panel as never,
        inlineFrame: options.inline ? (iframe as HTMLIFrameElement) : undefined,
        policy: options.policy,
        download: options.download,
    });
}

/** Publish one lifecycle per named frame, including embeds inserted after page load. */
export function publishHost(win: HostWindow & Record<string, unknown>): void {
    // A CMS can include the same bundle more than once on a page.
    const host = win.exeExternalMediaHost as { observe?: unknown; attach?: unknown } | undefined;
    if (typeof host?.observe === 'function' && typeof host.attach === 'function') return;
    const attached = new WeakMap<HostFrame, AttachedMediaHost>();
    const observers = new Map<string, { detach(): void }>();

    function mount(frame: HostFrame, options?: AttachOptions): AttachedMediaHost {
        const previous = attached.get(frame);
        if (previous) return previous;
        const host = attach(win, frame, options);
        const handle = {
            close: host.close,
            detach() {
                if (attached.get(frame) !== handle) return;
                attached.delete(frame);
                host.detach();
            },
        };
        attached.set(frame, handle);
        return handle;
    }

    function observe(selector: string, download?: DownloadButton) {
        const existing = observers.get(selector);
        if (existing) return existing;
        const doc = win.document;
        const frames = new Map<HTMLIFrameElement, { source: Window; host: AttachedMediaHost }>();

        function update(element: Element) {
            if (element.localName !== 'iframe') return;
            const frame = element as HTMLIFrameElement;
            const flags = frame.getAttribute('sandbox')?.toLowerCase().split(/\s+/);
            const allowed =
                frame.isConnected &&
                frame.ownerDocument === doc &&
                frame.matches(selector) &&
                flags?.includes('allow-scripts') &&
                flags.every(flag =>
                    ['', 'allow-scripts', 'allow-forms', 'allow-downloads', 'allow-presentation'].includes(flag),
                );
            const source = allowed && frame.contentWindow;
            const current = frames.get(frame);
            // Reinserting the same element can replace its window in a single mutation batch.
            if (current) {
                if (current.source === source) return;
                current.host.detach();
                frames.delete(frame);
            }
            if (source)
                frames.set(frame, { source, host: mount(frame, { inline: true, policy: { strict: true }, download }) });
        }

        doc.querySelectorAll(selector).forEach(update);
        const observer = new doc.defaultView!.MutationObserver(records => {
            if (records.some(record => record.removedNodes.length)) {
                for (const frame of [...frames.keys()]) update(frame);
            }
            for (const record of records) {
                if (record.type === 'attributes') update(record.target as Element);
                for (const node of record.addedNodes) {
                    if (node.nodeType !== 1) continue;
                    update(node as Element);
                    (node as Element).querySelectorAll(selector).forEach(update);
                }
            }
        });
        observer.observe(doc, { childList: true, subtree: true, attributeFilter: ['sandbox'] });
        const handle = {
            detach() {
                observer.disconnect();
                for (const { host } of frames.values()) host.detach();
                frames.clear();
                if (observers.get(selector) === handle) observers.delete(selector);
            },
        };
        observers.set(selector, handle);
        return handle;
    }

    win.exeExternalMediaHost = { attach: mount, observe, deferProviderFrames };
}
