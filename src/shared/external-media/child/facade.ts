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
 * Nothing is requested from any provider until the learner presses that button, or presses
 * something that makes the page add the frame there and then (a lightbox, a hotspot).
 * Only an ordinary provider embed has a place for the player. Questions keep their separate
 * player.
 *
 * A box is what it says in its markup and nothing more: the address it stands for and its
 * state are attributes, and one listener on the document hears every button. A page that
 * writes a block again from its markup (a set of tabs, a block that folds) gets boxes that
 * work, where a listener on each button would be gone. And it is made of nothing a
 * paragraph cannot hold, as a frame is not: markup with a block in a paragraph does not
 * read back as it was written, and the box would leave the place its frame was given.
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
import type { OpenMediaRequest } from '../media/media-child';
import { DEFERRED_SRC_ATTR } from '../protocol/messages';
import { getProvider, parseExternalMedia } from '../providers/registry';
import { contentBase, isCrossOriginHttps, isExternalEmbed, isPdfUrl, type RuntimeWindow } from './environment';

/** Marks a facade and carries its state, so a stylesheet or a test can read it. */
export const FACADE_ATTR = 'data-exe-embed-facade';
export type FacadeState = 'idle' | 'opening' | 'open' | 'unavailable';
/** Marks a box that is too small for a player: its video is shown wherever the host shows one. */
const ASIDE_ATTR = 'data-exe-embed-aside';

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
    navigator?: { userActivation?: { isActive?: boolean } };
    requestAnimationFrame?(callback: () => void): unknown;
}

export interface FacadeOptions {
    win: FacadeWindow;
    /**
     * Ask the host to show something. Absent when there is nobody to ask — a document
     * that is not framed — and then a facade is its link and nothing more.
     */
    openMedia?(request: OpenMediaRequest): Promise<MediaController | null>;
    /**
     * True when the interactive video has been given the player it waits for
     * (`child/legacy-youtube`), so its own start link works and is left alone.
     */
    legacyDriven?: boolean;
}

export interface Facades {
    /**
     * Replace every embed under `root` that has not been replaced yet.
     * @param live the page has changed since it loaded, and this looks at what it added.
     */
    scan(root: ParentNode & { ownerDocument?: Document | null }, live?: boolean): Element[];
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

export function translated(win: Pick<FacadeWindow, '$exe_i18n'>, key: keyof typeof FACADE_TEXT, value = ''): string {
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
            request: Object.assign(
                { provider: resource.provider, videoId: resource.resourceId, passive: true, autoplay: true },
                start > 0 && { start },
                // The player the address named, and the address for a host that knows of none.
                resource.player && { player: resource.player, address: url.href },
            ),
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

/**
 * A width/height attribute as a CSS length, read as a browser reads it: the number it starts
 * with, in pixels unless a `%` follows, and nothing of what comes after.
 */
export function cssSize(value: string | null, fallback: string): string {
    const [, size, share] = /^\s*(\d+\.?\d*)(%?)/.exec(value ?? '') ?? [];
    return size ? size + (share || 'px') : fallback;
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

/**
 * A box where the iframe was, the size the iframe was.
 * @param floor whether it is given YouTube's smallest player when the author gave it no size.
 */
function createBox(maker: Document, frame: Element, win: FacadeWindow, floor: boolean): HTMLElement {
    const box = maker.createElement('span');
    box.className = frame.className;
    box.setAttribute(FACADE_ATTR, 'idle');

    const style = box.style;
    // What the author said of the frame there: its float, its margins, how it is displayed,
    // and a size or a shape that goes on fitting its container.
    style.cssText = frame.getAttribute('style') ?? '';
    // A frame is a part of its line of text, and stands on it by its bottom edge.
    if (!style.display) style.display = 'inline-block';
    style.overflow = 'hidden';
    // ponytail: only the author's `max-width` is kept. One written as `max-inline-size` is
    // still overridden here; test for that property too if authors come to write it.
    if (!style.maxWidth) style.maxWidth = '100%';
    style.boxSizing = 'border-box';
    style.background = '#000';
    if (isPositioned(frame, win)) {
        // Take the iframe's place over its container: in flow, the box would fall below a
        // zero-height container and be clipped by its overflow.
        style.position = 'absolute';
        style.top = '0';
        style.left = '0';
        style.width = '100%';
        style.height = '100%';
        return box;
    }
    const written = style.width || style.height || style.aspectRatio;
    if (floor && !written && !frame.hasAttribute('width') && !frame.hasAttribute('height')) style.minHeight = '200px';
    // Then what its attributes say, then what the page made of it. A frame that could not
    // be measured (in a block that starts closed) is the size of a frame with no size, and
    // not a box of none for ever.
    const rect = frame.getBoundingClientRect?.() ?? { width: 0, height: 0 };
    if (!style.width) style.width = cssSize(frame.getAttribute('width'), `${rect.width || 300}px`);
    if (!style.height && !style.aspectRatio) {
        style.height = cssSize(frame.getAttribute('height'), `${rect.height || 150}px`);
        // A share of a height the container does not have: a browser gives such a frame
        // the height of one with no size, and would give a box nothing.
        if (/%$/.test(style.height) && frame.clientHeight === 150) style.height = '150px';
    }
    return box;
}

export function createFacades({ win, openMedia, legacyDriven }: FacadeOptions): Facades {
    // A browser may dispatch an event SYNCHRONOUSLY from inside a DOM mutation — replacing
    // the last pending iframe completes the document load and fires `load` right there —
    // and a scan started from such a listener would re-enter this one holding a node list
    // captured before any of it happened. A scan that begins inside another does nothing.
    let scanning = false;
    /** The boxes built here, or found and taken on: any other is a copy the page made. */
    const held = new WeakSet<Element>();

    function linkTo(maker: Document, described: Described): HTMLElement {
        const link = maker.createElement('a');
        link.setAttribute('href', described.href);
        link.setAttribute('target', '_blank');
        link.setAttribute('rel', 'noopener noreferrer');
        link.textContent = described.link;
        link.style.cssText = 'color:#fff;text-decoration:underline';
        return link;
    }

    function build(maker: Document, frame: Element, described: Described, src: string, note?: string): HTMLElement {
        const request = openMedia && described.request;
        const box = createBox(
            maker,
            frame,
            win,
            // Reserve YouTube's minimum viewport before Play.
            !note && !!request && 'provider' in request && request.provider === 'youtube',
        );
        box.setAttribute(DEFERRED_SRC_ATTR, src);
        const title = frame.getAttribute('title');
        const inside = maker.createElement('span');
        // As wide as the box, and to a container that takes its width from what is in it, as
        // wide as a frame with no size and not as its words: a share of that width, which is
        // what the box may have been given, comes to nothing else.
        inside.style.cssText =
            'display:flex;flex-direction:column;align-items:center;justify-content:center;gap:.75em;' +
            'width:300px;min-width:100%;max-width:100%;height:100%;box-sizing:border-box;padding:1em;text-align:center';
        box.appendChild(inside);
        // The colour is on each line: a theme that colours every element of its kind beats
        // what a line would take from the box.
        const say = (text: string) => {
            const line = maker.createElement('span');
            line.textContent = text;
            line.style.cssText = 'color:#fff';
            return inside.appendChild(line);
        };

        if (note) {
            say(note);
            box.setAttribute(ASIDE_ATTR, '');
            box.style.display = 'block';
            box.style.width = '100%';
            box.style.height = 'auto';
        }
        if (request) {
            const button = maker.createElement('button');
            button.setAttribute('type', 'button');
            button.textContent = described.button ?? '';
            // Several videos on a page would otherwise be several buttons that all say Play.
            if (title) button.setAttribute('aria-label', `${described.button}: ${title}`);
            button.style.cssText = 'font:inherit;font-weight:600;padding:.5em 1.25em;cursor:pointer';
            inside.appendChild(button);
        }
        // Said where the link would be, while there may be a host to offer the link itself.
        if (request && described.source) say(described.source);
        else inside.appendChild(linkTo(maker, described));
        // Announced when it changes: the reason arrives with the link that is the remedy.
        say('').setAttribute('role', 'status');
        return box;
    }

    function set(box: Element, state: FacadeState): void {
        box.setAttribute(FACADE_ATTR, state);
        const button = box.querySelector('button');
        if (button) button.disabled = state === 'opening' || state === 'open';
    }

    /**
     * The host will not, or there is no host: what is left is the link, and saying so.
     * A host that refuses offers a provider's link itself; with no host (`alone`) it
     * is this one or none.
     */
    function giveUp(box: Element, described: Described, alone: boolean): void {
        set(box, 'unavailable');
        box.querySelector('button')?.remove();
        const status = box.querySelector('[role="status"]');
        if (!status) return;
        status.textContent = translated(win, 'cannotShowHere');
        const source = status.previousElementSibling;
        if (alone && source?.tagName === 'SPAN') source.replaceWith(linkTo(box.ownerDocument, described));
    }

    /** Ask the host for what the box stands for, as its markup says it now. */
    function open(box: Element, autoplay = true): void {
        const src = box.getAttribute(DEFERRED_SRC_ATTR);
        if (!openMedia || !src) return;
        const described = describe(src, contentBase(win), win);
        const request = described.request;
        if (!request) return;
        set(box, 'opening');
        const status = box.querySelector('[role="status"]');
        if (status) status.textContent = '';
        openMedia(
            'provider' in request
                ? // The player goes where the box is, unless the box is no place for one.
                  Object.assign({}, request, { autoplay }, !box.hasAttribute(ASIDE_ATTR) && { element: box })
                : request,
        ).then(
            media => {
                if (!media) {
                    giveUp(box, described, true);
                    return;
                }
                media.on('ready', () => set(box, 'open'));
                media.on('closed', () => set(box, 'idle'));
                media.on('error', payload => {
                    const error = payload as { code?: string; fatal?: boolean };
                    if (error.fatal) giveUp(box, described, false);
                    // Autoplay refusal still leaves the player's Play button available.
                    else if (error.code !== 'play_blocked' && status)
                        status.textContent = translated(win, 'cannotShowHere');
                });
            },
            () => giveUp(box, described, true),
        );
    }

    // One listener for every button, of every box there is or will be. Before anything in
    // the page hears the press, and so before anything can keep it.
    (win.document as Document | undefined)?.addEventListener?.(
        'click',
        event => {
            const box = (event.target as Element).closest?.('button')?.closest(`[${FACADE_ATTR}]`);
            if (box) open(box);
        },
        true,
    );

    return {
        scan(root, live) {
            if (scanning) return [];
            scanning = true;
            const created: Element[] = [];
            try {
                const base = contentBase(win);
                const maker = (root.ownerDocument ?? (root as unknown as Document)) as Document;
                // The page added it while the learner's press was still being answered: a
                // lightbox, a hotspot. The press was the asking.
                const pressed = () => win.navigator?.userActivation?.isActive;
                const added = live && pressed();
                for (const frame of Array.from(
                    root.querySelectorAll(`[${FACADE_ATTR}], iframe[src], iframe[${DEFERRED_SRC_ATTR}]`),
                )) {
                    if (frame.hasAttribute(FACADE_ATTR)) {
                        // A box nobody here built: a copy the page made, by writing the block
                        // it is in again from its markup. Nothing is open in it, whatever the
                        // one it copies said.
                        if (!held.has(frame) && frame.getAttribute(FACADE_ATTR) !== 'unavailable') set(frame, 'idle');
                        held.add(frame);
                        continue;
                    }
                    const src = frame.getAttribute(DEFERRED_SRC_ATTR) ?? frame.getAttribute('src');
                    if (!src || !isExternalEmbed(src, base)) continue;
                    const described = describe(src, base, win);
                    const box = build(maker, frame, described, src);
                    frame.parentNode?.replaceChild(box, frame);
                    held.add(box);
                    created.push(box);
                    // Only what the registry knows: any other address is the host's to refuse.
                    if (!added || !described.source) continue;
                    // When the page shows it, which a lightbox does a moment after putting it
                    // in: asked for before it has a place, the video is shown beside the page.
                    const shown = () => {
                        if (box.getBoundingClientRect().width >= 1) open(box, /[?&]autoplay=1/.test(src));
                        else if (box.isConnected && pressed()) win.requestAnimationFrame?.(shown);
                    };
                    shown();
                }

                // The interactive video, by the markup every export of it carries: the address
                // of its video in a hidden paragraph, and a start link that reports the attempt
                // as begun and reveals a player its script fills once the provider's own has
                // loaded. Here that never happens, so the link would start what cannot be
                // finished. Its place gets the video as an ordinary embed, and says so.
                // Unless that script was handed the player it waits for (`legacyDriven`), or
                // plays the video in a player of its own, as it does one of the Mediateca.
                const legacy = root.querySelector('#exe-interactive-video-file a[href]')?.getAttribute('href') ?? '';
                const video = !legacyDriven && parseExternalMedia(legacy);
                const start = video && video.provider !== 'mediateca-madrid' && root.querySelector('#start-activity');
                if (start) {
                    const box = build(maker, start, describe(legacy, base, win), legacy, LEGACY_VIDEO_NOTE);
                    start.parentNode?.replaceChild(box, start);
                    held.add(box);
                    created.push(box);
                }
            } finally {
                scanning = false;
            }
            return created;
        },
    };
}
