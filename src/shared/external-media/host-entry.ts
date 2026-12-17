/**
 * Host bundle entry: what runs on the trusted page that frames the content.
 *
 * Wiring only. The lifecycle is `media/media-host`, the surface `media/panel`, and what
 * may be shown `host/url-policy`.
 *
 * A host attaches to ONE content frame it names. There is no scan of the page for frames:
 * a frame the host did not name is not one whose requests it should be answering.
 *
 * It publishes one name:
 *
 *   window.exeExternalMediaHost = { attach(iframe, options), deferProviderFrames(html) }
 *
 * `deferProviderFrames` is for a host that has the content document as text before it
 * serves it (`host/defer-frames`). A host that only frames a document has no use for it.
 */
import { deferProviderFrames } from './host/defer-frames';
import type { EmbedPolicy } from './host/url-policy';
import { attachMediaHost, type AttachedMediaHost } from './media/media-host';

export interface AttachOptions {
    /**
     * Where to show driven videos, notices and content without a usable inline slot.
     * Without a container the panel floats in a corner of the page.
     */
    panel?: unknown;
    /** Keep ordinary provider embeds in their original place within this frame. */
    inline?: boolean;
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
    document: unknown;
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
    });
}

/** Publish the host onto a window. */
export function publishHost(win: HostWindow & Record<string, unknown>): void {
    win.exeExternalMediaHost = {
        attach: (iframe: HostFrame, options?: AttachOptions) => attach(win, iframe, options),
        deferProviderFrames,
    };
}
