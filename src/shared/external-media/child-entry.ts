/**
 * Child bundle entry: what runs inside the content document.
 *
 * Wiring only. What an embed becomes is decided in `child/facade`, where the document is
 * running in `child/environment`, and how the host is asked in `media/media-child`.
 *
 * The load-bearing property is WHERE it acts: only in a sandboxed document, the one place
 * an author's external embeds are known not to work. A package on `file://`, in another
 * LMS that frames it same-origin, or in an ePub reader is left exactly as authored and pays
 * for no observer. And it never waits on a host to do its part: a facade is useful with no
 * host at all, so nothing is ever left as a box that only someone else can fill.
 *
 * It publishes one name:
 *
 *   window.exeExternalMediaChild = { media }
 *
 * `media.openMedia()` is what an iDevice that drives a video calls directly.
 */
import { isFramed, isSandboxedOpaque, type RuntimeWindow } from './child/environment';
import { createFacades } from './child/facade';
import { installLegacyYoutube } from './child/legacy-youtube';
import { createMediaBridge, type MediaBridge, type OpenMediaRequest } from './media/media-child';

interface ObserverConstructor {
    new (callback: () => void): { observe(target: unknown, options?: unknown): void };
}

export interface ChildWindow extends RuntimeWindow {
    document: RuntimeWindow['document'] & {
        documentElement?: unknown;
        body?: unknown;
        readyState?: string;
    };
    MutationObserver?: ObserverConstructor;
}

export interface ChildEntry {
    /** False where embeds are left as authored: any document that is not sandboxed. */
    started: boolean;
}

/** Replace the document's external embeds with facades, and keep doing so as content arrives. */
export function startChild(win: ChildWindow, media: MediaBridge): ChildEntry {
    if (!isSandboxedOpaque(win)) return { started: false };

    // An unframed document has nobody to ask, and a button that could only fail.
    const openMedia = isFramed(win) ? (request: OpenMediaRequest) => media.openMedia(request) : undefined;
    const facades = createFacades({
        win,
        openMedia,
        // The interactive video of an export from before it could ask a host itself.
        legacyDriven: !!openMedia && installLegacyYoutube({ win: win as never, openMedia }),
    });
    const scan = (live?: boolean) => {
        facades.scan((win.document.body ?? win.document) as never, live);
    };

    scan();
    // An iDevice may render its embed after load, and a page may write a block again from
    // its markup. childList only: nothing here measures.
    if (win.MutationObserver && win.document.documentElement) {
        new win.MutationObserver(() => scan(true)).observe(win.document.documentElement, {
            childList: true,
            subtree: true,
        });
    }
    return { started: true };
}

/**
 * Run `boot` as soon as the document has a body to scan, and not before.
 *
 * `DOMContentLoaded` rather than `load`: the facades must be in place before the page is
 * painted, or the reader watches broken embeds turn into them.
 */
export function bootWhenReady(
    doc: { readyState?: string; addEventListener(type: string, fn: () => void): void },
    boot: () => void,
): void {
    if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', boot);
    else boot();
}

/** Publish the child onto a window and return its media bridge. */
export function publishChild(win: ChildWindow & Record<string, unknown>): MediaBridge {
    const media = createMediaBridge({
        win: win as never,
        createHelloId: () => {
            const crypto = (win as { crypto?: { randomUUID?(): string } }).crypto;
            // A collision would pair a document with someone else's welcome, so prefer the
            // platform's generator and fall back only where it is unavailable.
            return crypto?.randomUUID?.() ?? `h-${Math.random().toString(36).slice(2)}`;
        },
    });
    win.exeExternalMediaChild = { media };
    return media;
}
