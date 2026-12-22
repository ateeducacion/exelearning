/**
 * What an author's external embed becomes in a sandboxed document.
 *
 * A sandbox reaches into every frame nested in the document it is on, so a provider's
 * player embedded there runs without an origin of its own and does not work. Leaving it in
 * place leaves a broken box. So each such embed is replaced, once, by a FACADE of the same
 * size that says what it stands for and offers one more thing when there is a host to ask:
 * a button that has the host show it (`media/media-child`).
 *
 * One link is not the content's to offer where there is a host: the one to a provider's own
 * page. A tab opened from a sandbox is sandboxed too, unless the host chose otherwise, and
 * a provider's page does not load in one. The host offers a trusted link if playback fails.
 * The box names the provider and gets the link back only if there is no host.
 *
 * Nothing is requested from any provider until the learner presses that button.
 * Only an ordinary provider embed has a slot. Questions keep their separate player.
 *
 * Three kinds of embed, told apart here and nowhere else in the content:
 *
 *  - a provider the registry knows: asked for by provider and id, never by URL, and
 *    linked to the provider's own page for it;
 *  - any other https embed on another host: asked for by its URL, which the host's own
 *    policy accepts or refuses;
 *  - a document (PDF): a link and nothing else. Showing author files is not the host
 *    player's business.
 */
import type { MediaController, OpenOptions } from '../media/controller';
import { DEFERRED_SRC_ATTR, type MediaSlot } from '../protocol/messages';
import { isMediaSlot } from '../protocol/schemas';
import { getProvider, parseExternalMedia } from '../providers/registry';
import { contentBase, isCrossOriginHttps, isExternalEmbed, isPdfUrl, type RuntimeWindow } from './environment';

/** Marks a facade and carries its state, so a stylesheet or a test can read it. */
export const FACADE_ATTR = 'data-exe-embed-facade';
export type FacadeState = 'idle' | 'opening' | 'open' | 'unavailable';

/**
 * English sources, by their `$exe_i18n` key. All are declared with `c_()` in
 * `public/app/common/common_i18n.js`, so an export shows them in the content's language.
 */
export const FACADE_TEXT = {
    play: 'Play',
    viewContentFrom: 'View content from %s',
    newWindow: 'New window',
    cannotShowHere: 'This content cannot be shown here. Open it in a new window.',
} as const;

/**
 * Said in an interactive video whose own player cannot be driven from here: its video is
 * not a YouTube one, or there is no host to play it. English only: no export carries a
 * translation of it.
 */
export const LEGACY_VIDEO_NOTE = 'The questions of this video cannot be shown here.';

export interface FacadeWindow extends RuntimeWindow {
    $exe_i18n?: Record<string, string>;
    getComputedStyle?(node: Element): { position?: string } | null;
}

export interface FacadeOptions {
    win: FacadeWindow;
    /**
     * Ask the host to show something. Absent when there is nobody to ask — a document
     * that is not framed — and then a facade is its link and nothing more.
     */
    openMedia?(request: OpenOptions): Promise<MediaController | null>;
    /**
     * True when the interactive video has been given the player it waits for
     * (`child/legacy-youtube`), so its own start link works and is left alone.
     */
    legacyDriven?: boolean;
}

export interface Facades {
    /** Replace every embed under `root` that has not been replaced yet. */
    scan(root: ParentNode & { ownerDocument?: Document | null }): Element[];
}

/** What a facade says and asks for. `request` is absent for a document. */
interface Described {
    href: string;
    link: string;
    button?: string;
    request?: OpenOptions;
    /** A provider's host name: its page is the host's to link to, and this is said instead. */
    source?: string;
}

function translated(win: FacadeWindow, key: keyof typeof FACADE_TEXT, value = ''): string {
    const own = win.$exe_i18n?.[key];
    return (typeof own === 'string' && own ? own : FACADE_TEXT[key]).replace('%s', value);
}

/** `src` is an external embed, so it parses against `base`. */
function describe(src: string, base: string | undefined, win: FacadeWindow): Described {
    const url = new URL(src, base);

    const resource = parseExternalMedia(url.href);
    const provider = resource && getProvider(resource.provider);
    if (resource && provider) {
        // The one thing an author commonly says in the address that is worth keeping.
        const start = Math.floor(Number(url.searchParams.get('start')));
        return {
            href: provider.buildWatchUrl(resource.resourceId) ?? url.href,
            link: translated(win, 'viewContentFrom', url.hostname),
            button: translated(win, 'play'),
            source: url.hostname,
            request: {
                provider: resource.provider,
                videoId: resource.resourceId,
                passive: true,
                autoplay: true,
                ...(start > 0 ? { start } : {}),
            },
        };
    }

    if (isPdfUrl(src, base) || !isCrossOriginHttps(src, base)) {
        let file = url.pathname.split('/').pop() ?? '';
        try {
            file = decodeURIComponent(file);
        } catch {
            // A stray `%` is part of the name. It must not stop the rest of the page.
        }
        const own = !isCrossOriginHttps(src, base);
        return { href: url.href, link: own && file ? file : translated(win, 'viewContentFrom', url.hostname) };
    }

    return {
        href: url.href,
        link: translated(win, 'newWindow'),
        button: translated(win, 'viewContentFrom', url.hostname),
        request: { url: url.href },
    };
}

/** Render a width/height attribute as a CSS length. */
function cssSize(value: string | null, fallback: string): string {
    if (!value) return fallback;
    return /^[0-9]+$/.test(value) ? `${value}px` : value;
}

/** Whether the author positioned the iframe over its container (responsive snippets). */
function isPositioned(frame: Element, win: FacadeWindow): boolean {
    let position = '';
    try {
        position = win.getComputedStyle?.(frame)?.position ?? '';
    } catch {
        position = '';
    }
    if (!position) position = (frame as HTMLElement).style?.position ?? '';
    return position === 'absolute' || position === 'fixed';
}

/** A box where the iframe was, the size the iframe was. */
function createBox(maker: Document, frame: Element, win: FacadeWindow): HTMLElement {
    const box = maker.createElement('div');
    box.className = frame.className;
    box.setAttribute(FACADE_ATTR, 'idle');

    const style = box.style;
    style.maxWidth = '100%';
    style.boxSizing = 'border-box';
    if (isPositioned(frame, win)) {
        // Take the iframe's place over its container: in flow, the box would fall below a
        // zero-height container and be clipped by its overflow.
        style.position = 'absolute';
        style.top = '0';
        style.left = '0';
        style.width = '100%';
        style.height = '100%';
    } else {
        const rect = frame.getBoundingClientRect?.() ?? { width: 0, height: 0 };
        style.width = cssSize(frame.getAttribute('width'), `${rect.width || 0}px`);
        style.height = cssSize(frame.getAttribute('height'), `${rect.height || 0}px`);
    }
    style.display = 'flex';
    style.flexDirection = 'column';
    style.alignItems = 'center';
    style.justifyContent = 'center';
    style.gap = '0.75em';
    style.padding = '1em';
    style.textAlign = 'center';
    style.background = '#000';
    style.color = '#fff';
    return box;
}

function measure(box: HTMLElement): MediaSlot | undefined {
    const { left, top, width, height } = box.getBoundingClientRect();
    const slot = { left, top, width, height };
    return isMediaSlot(slot) ? slot : undefined;
}

/** Follow scroll, responsive layout and content shifts only while this video owns the slot. */
function followSlot(box: HTMLElement, media: MediaController, previous: MediaSlot): void {
    const win = box.ownerDocument.defaultView;
    if (!win?.ResizeObserver) return;
    const update = () => {
        const slot = measure(box);
        if (!slot) return media.close();
        if (
            slot.left !== previous.left ||
            slot.top !== previous.top ||
            slot.width !== previous.width ||
            slot.height !== previous.height
        ) {
            media.place(slot);
            previous = slot;
        }
    };
    const resize = new win.ResizeObserver(update);
    resize.observe(box);
    resize.observe(win.document.body);
    win.addEventListener('scroll', update, true);
    win.addEventListener('resize', update);
    const stop = () => {
        resize.disconnect();
        win.removeEventListener('scroll', update, true);
        win.removeEventListener('resize', update);
    };
    media.on('closed', stop);
    media.on('error', event => {
        if ((event as { fatal?: boolean }).fatal) stop();
    });
}

export function createFacades({ win, openMedia, legacyDriven }: FacadeOptions): Facades {
    // A browser may dispatch an event SYNCHRONOUSLY from inside a DOM mutation — replacing
    // the last pending iframe completes the document load and fires `load` right there —
    // and a scan started from such a listener would re-enter this one holding a node list
    // captured before any of it happened. A scan that begins inside another does nothing.
    let scanning = false;

    function build(maker: Document, frame: Element, described: Described, note?: string): HTMLElement {
        const box = createBox(maker, frame, win);
        const title = frame.getAttribute('title');

        if (note) {
            const said = maker.createElement('p');
            said.textContent = note;
            said.style.margin = '0';
            box.appendChild(said);
        }

        const status = maker.createElement('p');
        // Announced when it changes: the reason arrives with the link that is the remedy.
        status.setAttribute('role', 'status');
        status.style.margin = '0';

        const link = maker.createElement('a');
        link.setAttribute('href', described.href);
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
        link.textContent = described.link;
        link.style.color = '#fff';
        link.style.textDecoration = 'underline';

        const request = described.request;
        // Said where the link would be, while there may be a host to offer the link itself.
        let source: HTMLElement | null = null;
        if (described.source && request && openMedia) {
            source = maker.createElement('p');
            source.textContent = described.source;
            source.style.margin = '0';
        }
        if (request && openMedia) {
            // Reserve YouTube's minimum viewport before Play.
            if (!note && 'provider' in request && request.provider === 'youtube') {
                box.style.minHeight = '200px';
            }
            const button = maker.createElement('button');
            button.setAttribute('type', 'button');
            button.textContent = described.button ?? '';
            // Several videos on a page would otherwise be several buttons that all say Play.
            if (title) button.setAttribute('aria-label', `${described.button}: ${title}`);
            button.style.font = 'inherit';
            button.style.fontWeight = '600';
            button.style.padding = '0.5em 1.25em';
            button.style.cursor = 'pointer';

            const set = (state: FacadeState) => {
                box.setAttribute(FACADE_ATTR, state);
                button.disabled = state === 'opening' || state === 'open';
            };
            /**
             * The host will not, or there is no host: what is left is the link, and saying so.
             * A host that refuses offers a provider's link itself; with no host (`alone`) it
             * is this one or none.
             */
            const giveUp = (alone: boolean) => {
                set('unavailable');
                button.remove();
                status.textContent = translated(win, 'cannotShowHere');
                if (alone && source) {
                    source.parentNode?.replaceChild(link, source);
                    source = null;
                }
            };

            button.addEventListener('click', () => {
                set('opening');
                status.textContent = '';
                const slot = !note && 'provider' in request ? measure(box) : undefined;
                openMedia(slot ? { ...request, slot } : request).then(
                    media => {
                        if (!media) {
                            giveUp(true);
                            return;
                        }
                        if (slot && media.inline) followSlot(box, media, slot);
                        media.on('ready', () => set('open'));
                        media.on('closed', () => set('idle'));
                        media.on('error', payload => {
                            const error = payload as { code?: string; fatal?: boolean };
                            if (error.fatal) giveUp(false);
                            // Autoplay refusal still leaves the player's Play button available.
                            else if (error.code !== 'play_blocked')
                                status.textContent = translated(win, 'cannotShowHere');
                        });
                    },
                    () => giveUp(true),
                );
            });
            box.appendChild(button);
        }

        box.appendChild(source ?? link);
        box.appendChild(status);
        return box;
    }

    return {
        scan(root) {
            if (scanning) return [];
            scanning = true;
            const created: Element[] = [];
            try {
                const base = contentBase(win);
                const maker = (root.ownerDocument ?? (root as unknown as Document)) as Document;
                for (const frame of Array.from(root.querySelectorAll(`iframe[src], iframe[${DEFERRED_SRC_ATTR}]`))) {
                    const src = frame.getAttribute(DEFERRED_SRC_ATTR) ?? frame.getAttribute('src');
                    if (!src || !isExternalEmbed(src, base)) continue;
                    const box = build(maker, frame, describe(src, base, win));
                    frame.parentNode?.replaceChild(box, frame);
                    created.push(box);
                }

                // The interactive video, by the markup every export of it carries: the address
                // of its video in a hidden paragraph, and a start link that reports the attempt
                // as begun and reveals a player its script fills once the provider's own has
                // loaded. Here that never happens, so the link would start what cannot be
                // finished. Its place gets the video as an ordinary embed, and says so.
                // Unless that script was handed the player it waits for (`legacyDriven`).
                const legacy = root.querySelector('#exe-interactive-video-file a[href]')?.getAttribute('href') ?? '';
                const start =
                    !legacyDriven && parseExternalMedia(legacy) ? root.querySelector('#start-activity') : null;
                if (start) {
                    const box = build(maker, start, describe(legacy, base, win), LEGACY_VIDEO_NOTE);
                    box.style.width = '100%';
                    box.style.height = 'auto';
                    start.parentNode?.replaceChild(box, start);
                    created.push(box);
                }
            } finally {
                scanning = false;
            }
            return created;
        },
    };
}
