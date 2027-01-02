/**
 * Where an element of the content is, and how much of it shows.
 *
 * The host draws its player over the content's frame, not in it. Nothing in this document
 * can move that player, hide it, clip it or paint over it, so whatever the page does to the
 * element the player stands on has to be found and told: where it is, the part of it that
 * scrolling containers leave in view, what the page paints over it, and whether it can be
 * seen at all. It is measured again on every animation frame while a player is over it,
 * because a page moves things in ways that fire no event: a menu that closes, a dialog that
 * slides.
 *
 * What is over the element is found by asking the browser what it would hit at a point, and
 * never by a class name. A layer that paints nothing is looked through: the question games
 * lay one over their video, at an opacity of 0.00001, to keep the pointer off it, and keep
 * the empty box of their text slides there as well.
 *
 * Known limits:
 *  - a box is taken to paint nothing when it has no background and no words of its own, so
 *    what it paints with a border, a shadow or a pseudo-element ends up under the player;
 *  - something over the element that ignores the pointer (`pointer-events: none`) is not
 *    found;
 *  - `content-visibility: hidden` on an ancestor is not looked for;
 *  - nor is a transformed ancestor of a fixed element, which would clip it;
 *  - a bar fixed to the left or the right edge is cut out as any other thing over the
 *    element is, and hides it once it is over its centre;
 *  - something smaller than `STEP` across or down can fall between two points;
 *  - the player trails an element that moves by one frame.
 */
import { MAX_HOLES, type MediaPlacement, type MediaSlot } from '../protocol/messages';

/**
 * What an element measures as: `undefined` once it has left the document, `null` while it
 * has no box, and otherwise what a `place` says.
 */
export type Measured = MediaPlacement | null | undefined;

/** Under this opacity nothing of a layer can be seen. */
const UNSEEN = 0.01;

/**
 * How far apart the points are at which what is painted over the element is looked for. The
 * first and the last of them, across and down, are a pixel inside the edges of what is in
 * view: what is over a part of the element crosses an edge, however little of it reaches in.
 */
const STEP = 24;

/**
 * How long it takes to have looked at every one of those points: while what is in view of
 * the element stays the same, and while it is changing. A row or so of them a frame, never
 * all at once: asked about every point of a video 578 by 356 in one go, a real page of two
 * hundred elements took 4 to 14 ms of a frame, five times a second (up to 21 ms in WebKit).
 * Where each thing found is, is read on every frame, so only something new waits to be seen.
 */
const SURVEY_MS = 200;
const MOVED_MS = 50;

type Edges = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;

/** Whether a point is in a box. */
export function inside({ left, top, right, bottom }: Edges, x: number, y: number): boolean {
    return x >= left && x < right && y >= top && y < bottom;
}

/**
 * A function that measures `element` each time it is called, with the time of the frame.
 * `plain` is for a host that takes a rectangle and nothing else: the box, or `null`.
 */
export function watchSlot(element: Element, plain?: boolean): (now?: number) => Measured {
    const doc = element.ownerDocument;
    const root = doc.documentElement;
    const styleOf = (node: Element) => (doc.defaultView as Window).getComputedStyle(node);
    /** What is painted over the element, and what the look under way has found of it so far. */
    let covers: Element[] = [];
    let fresh: Element[] = [];
    let taken: Edges[] = [];
    /**
     * How far down the element that look has got and may go, when it last went on, and what was
     * in view then. All of it is owed at first, and the clock starts at the first frame that
     * has a time: an open measures before any frame, with none to give.
     */
    let at = 1;
    let owed = 1e9;
    let last = 0;
    let seen = '';
    /** The layers that paint nothing which the last look at a point went through. */
    let veils: Element[] = [];

    /**
     * Whether a box paints nothing of its own at any point: a plain box with no colour, no
     * picture and no words. What is in it is asked about by itself.
     */
    const clear = (node: Element, style: CSSStyleDeclaration) =>
        /^rgba\(.*, 0\)$|^transparent$/.test(style.backgroundColor) &&
        style.backgroundImage === 'none' &&
        node instanceof (doc.defaultView as Window & typeof globalThis).HTMLElement &&
        !/^(IMG|VIDEO|AUDIO|CANVAS|IFRAME|OBJECT|EMBED|INPUT|SELECT|TEXTAREA)$/.test(node.tagName) &&
        !Array.from(node.childNodes).some(child => child.nodeType === 3 && (child.nodeValue as string).trim());

    /**
     * The topmost thing painted at a point that is not the element's own, if there is one.
     * ponytail: asks for all that is under the point every time. Asking for the topmost
     * alone first would spare the rest wherever nothing is over the element.
     */
    function over(x: number, y: number): Element | undefined {
        veils = [];
        next: for (const hit of doc.elementsFromPoint(x, y)) {
            // Itself, what is in it and what it is in: from here down nothing is over it.
            if (hit.contains(element) || element.contains(hit)) return;
            for (let node: Element | null = hit; node && !node.contains(element); node = node.parentElement) {
                const style = styleOf(node);
                if (+style.opacity < UNSEEN || (node === hit && clear(hit, style))) {
                    veils.push(hit);
                    continue next;
                }
            }
            return hit;
        }
    }

    /** The fixed or sticky box that what is painted at a point belongs to. */
    function bar(x: number, y: number): Edges | undefined {
        let found: Element | undefined;
        for (let node = over(x, y); node && !node.contains(element); node = node.parentElement as Element) {
            if (/fixed|sticky/.test(styleOf(node).position)) found = node;
        }
        return found?.getBoundingClientRect();
    }

    return (now = 0) => {
        last ||= now;
        if (!element.isConnected) return;
        const box = element.getBoundingClientRect();
        // No box: `display: none`, on it or above it.
        if (box.width < 1 || box.height < 1) return null;
        const slot: MediaSlot = { left: box.left, top: box.top, width: box.width, height: box.height };
        if (plain) return { slot };
        const hidden = { hidden: true };
        // Inherited, so the element's own value answers for everything above it.
        if (styleOf(element).visibility !== 'visible') return hidden;

        // The viewport, then every ancestor that clips. `body` and `html` are left out:
        // their overflow is the viewport's.
        let left = Math.max(box.left, 0);
        let top = Math.max(box.top, 0);
        let right = Math.min(box.right, root.clientWidth);
        let bottom = Math.min(box.bottom, root.clientHeight);
        let position = '';
        for (
            let node: Element | null = element;
            node && node !== doc.body && node !== root;
            node = node.parentElement
        ) {
            const style = styleOf(node);
            // Not inherited: read on the way up.
            if (+style.opacity < UNSEEN) return hidden;
            // An absolutely positioned box is not clipped by a static ancestor, whose
            // containing block it is not in, and a fixed one by none.
            if (node !== element) {
                if (
                    position === 'fixed' ||
                    (position === 'absolute' && style.position === 'static' && style.transform === 'none')
                )
                    continue;
                const outer = node.getBoundingClientRect();
                if (style.overflowX !== 'visible') {
                    left = Math.max(left, outer.left + node.clientLeft);
                    right = Math.min(right, outer.left + node.clientLeft + node.clientWidth);
                }
                if (style.overflowY !== 'visible') {
                    top = Math.max(top, outer.top + node.clientTop);
                    bottom = Math.min(bottom, outer.top + node.clientTop + node.clientHeight);
                }
            }
            position = style.position;
        }

        // The centre of what is left, not of the box: half a video scrolled out of a container
        // is still half a video.
        const x = (left + right) / 2;
        // A header or a footer that stays put while the page scrolls under it, as wide as
        // what is left: what is under it is cut off, and the rest goes on showing.
        if (right - left < 1 || bottom - top < 1) return hidden;
        let edge = bar(x, top + 1);
        if (edge && edge.left <= left && edge.right >= right) top = Math.max(top, edge.bottom);
        edge = bar(x, bottom - 1);
        if (edge && edge.left <= left && edge.right >= right) bottom = Math.min(bottom, edge.top);
        const y = (top + bottom) / 2;
        if (bottom - top < 1 || over(x, y)) return hidden;
        // A layer that paints nothing still takes the pointer. Over all that is in view, the
        // player must not take it either. Over a part of it there is no saying so, and a
        // player that can be pressed is the lesser harm: it may be showing a button to start.
        const through = veils.some(veil => {
            const edges = veil.getBoundingClientRect();
            return edges.left < left + 1 && edges.top < top + 1 && edges.right > right - 1 && edges.bottom > bottom - 1;
        });

        // Anything else painted over it, a button in a corner, is cut out of the player. The
        // first look is at all of it, and every one after goes on from where the last stopped.
        const view = `${left},${top},${right},${bottom}`;
        // How far down the look goes: a step past the bottom, for the row that is brought back
        // to the edge.
        const reach = bottom - top + STEP;
        owed = Math.min(owed + ((now - last) / (view === seen ? SURVEY_MS : MOVED_MS)) * reach, reach);
        last = now;
        seen = view;
        for (; at < owed; at += STEP) {
            const py = Math.min(top + at, bottom - 1);
            for (let column = left + 1; column < right + STEP && fresh.length < MAX_HOLES; column += STEP) {
                const px = Math.min(column, right - 1);
                if (taken.some(edges => inside(edges, px, py))) continue;
                let cover = over(px, py);
                if (!cover || fresh.includes(cover)) continue;
                // All of what it is part of, up to a box that would be over the centre,
                // which nothing is: a bar with its buttons is one thing. A box it is not
                // inside is not that: a fixed button is out of the flow of what it is in.
                for (
                    let up = cover.parentElement, edges: Edges;
                    up &&
                    !up.contains(element) &&
                    inside((edges = up.getBoundingClientRect()), px, py) &&
                    !inside(edges, x, y);
                    up = up.parentElement
                ) {
                    cover = up;
                }
                fresh.push(cover);
                taken.push(cover.getBoundingClientRect());
                // Cut out from this frame on, not from the end of the look.
                if (!covers.includes(cover)) covers.push(cover);
            }
        }
        if (owed >= reach) {
            covers = fresh;
            fresh = [];
            taken = [];
            at = 1;
            owed = 0;
        }
        const holes: MediaSlot[] = [];
        for (const cover of covers) {
            const edges = cover.getBoundingClientRect();
            const hole = {
                left: Math.max(edges.left, left),
                top: Math.max(edges.top, top),
                width: Math.min(edges.right, right) - Math.max(edges.left, left),
                height: Math.min(edges.bottom, bottom) - Math.max(edges.top, top),
            };
            if (hole.width >= 1 && hole.height >= 1 && holes.length < MAX_HOLES) holes.push(hole);
        }

        return Object.assign(
            { slot, clip: { left, top, width: right - left, height: bottom - top } },
            holes.length && { holes },
            through && { through },
        );
    };
}

/**
 * Measure on every animation frame and tell `send` what changed. `told` is what the host
 * already knows.
 * @returns a function that stops it.
 */
export function follow(
    element: Element,
    measure: (now?: number) => Measured,
    send: (measured: Measured) => void,
    told?: Measured,
): () => void {
    const win = element.ownerDocument.defaultView as Window;
    let last = JSON.stringify(told);
    let frame = 0;
    const tick = (now?: number) => {
        // Asked for first, so that a `send` that stops this stops it.
        frame = win.requestAnimationFrame(tick);
        const measured = measure(now);
        const key = JSON.stringify(measured);
        if (key === last) return;
        last = key;
        send(measured);
    };
    frame = win.requestAnimationFrame(tick);
    return () => win.cancelAnimationFrame(frame);
}
