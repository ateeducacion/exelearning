import type { MediaPlacement, MediaSlot } from '../protocol/messages';

/** A rectangle by its edges, in the content viewport. */
interface Box {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

/**
 * The box of a player that was opened hidden and has not been told where it goes: the size
 * a provider's own script gives a player nobody sized.
 */
const UNPLACED: MediaSlot = { left: 0, top: 0, width: 640, height: 360 };

/** The side of the host's own Play control, and how far it keeps from the corner of the frame. */
const CONTROL = 48;
const CONTROL_EDGE = 8;

/**
 * What a browser gives a popover that a box over the frame must not have, and where a box
 * in the top layer is measured from: the viewport.
 */
const TOP_LAYER = { position: 'fixed', margin: '0', border: '0', padding: '0', right: 'auto', bottom: 'auto' };

function box({ left, top, width, height }: MediaSlot): Box {
    return { left, top, right: left + width, bottom: top + height };
}

function meet(a: Box, b: Box): Box {
    return {
        left: Math.max(a.left, b.left),
        top: Math.max(a.top, b.top),
        right: Math.min(a.right, b.right),
        bottom: Math.min(a.bottom, b.bottom),
    };
}

/**
 * What is left of `whole` with every hole taken out, as rectangles that do not overlap.
 *
 * In rows, between every two edges that run across: with a fill rule instead, the part two
 * holes share would count as cut out twice, and show.
 */
function cut(whole: Box, holes: Box[]): Box[] {
    const over = holes.map(hole => meet(hole, whole)).filter(hole => hole.right > hole.left && hole.bottom > hole.top);
    const edges = [whole.top, whole.bottom, ...over.map(hole => hole.top), ...over.map(hole => hole.bottom)];
    const rows = [...new Set(edges)].sort((a, b) => a - b);
    const parts: Box[] = [];
    for (let row = 0; row + 1 < rows.length; row += 1) {
        const top = rows[row];
        const bottom = rows[row + 1];
        let left = whole.left;
        const across = over.filter(hole => hole.top < bottom && hole.bottom > top).sort((a, b) => a.left - b.left);
        for (const hole of across) {
            if (hole.left > left) parts.push({ left, top, right: hole.left, bottom });
            left = Math.max(left, hole.right);
        }
        if (left < whole.right) parts.push({ left, top, right: whole.right, bottom });
    }
    return parts;
}

/**
 * One outline round every part, as a `polygon()`: the shape every engine that clips at all
 * has taken for longest, where one that does not know a newer shape drops it and clips
 * nothing. From each part to the next and back the same way, so the links enclose nothing.
 */
function outline(parts: Box[]): string {
    const points: string[] = [];
    const back: string[] = [];
    for (const { left, top, right, bottom } of parts) {
        const first = `${left}px ${top}px`;
        points.push(first, `${right}px ${top}px`, `${right}px ${bottom}px`, `${left}px ${bottom}px`, first);
        back.unshift(first);
    }
    return `polygon(${points.concat(back.slice(1)).join(',') || '0 0'})`;
}

/**
 * Only the trusted iframe determines the clip. The content can position an approved
 * player inside it, never on a toolbar or the rest of the host page.
 *
 * The clip is a positioned box after the frame, so it is painted over whatever the page has
 * positioned before it without a `z-index`, the frame's own level or a higher one: a bar of
 * the page that must show over the course has to be given one.
 */
export function inlinePlayer(frame: HTMLIFrameElement, first: MediaPlacement) {
    const parent = frame.parentElement;
    const doc = frame.ownerDocument;
    const view = doc.defaultView;
    if (!parent || !view) return;
    const win: Window = view;
    const holder: HTMLElement = parent;
    const position = holder.style.position;
    /** The parent was positioned here, for the clip to be placed in it. */
    let positioned = false;

    const clip = doc.createElement('div');
    clip.className = 'exe-media-clip';
    clip.style.cssText =
        'position:absolute;overflow:clip;contain:paint;pointer-events:none;background:transparent!important';
    const mount = doc.createElement('div');
    mount.className = 'exe-media-inline';
    mount.style.cssText = 'position:absolute;overflow:hidden;pointer-events:auto;background:#111;color:white';
    // Beside the mount and not in it: what keeps the learner off the player must not keep
    // them off the control that starts it.
    const controls = doc.createElement('div');
    controls.style.cssText = `position:absolute;display:none;pointer-events:auto;width:${CONTROL}px;height:${CONTROL}px`;
    clip.append(mount, controls);
    parent.appendChild(clip);

    let at: MediaPlacement = { slot: UNPLACED };
    let offered = false;
    /** The clip is in the top layer, over a content frame that is the fullscreen element. */
    let top = false;
    /** The frame's content box, which the course is drawn in, and what the clip was last given. */
    let inner = { right: 0, bottom: 0 };
    let covered = '';

    /**
     * Put the clip over the frame's content box, at the level the frame is painted at, and
     * seen as far as the frame is.
     * @returns whether anything of that changed.
     */
    function cover(): boolean {
        const around = win.getComputedStyle(holder);
        // Looked at every time: a parent that is positioned only while it is the fullscreen
        // element is not once that ends, and the clip would be placed from further out.
        if (around.position === 'static') {
            holder.style.position = 'relative';
            positioned = true;
        }
        const style = win.getComputedStyle(frame);
        const pad = (side: string) => Number.parseFloat(style.getPropertyValue(`padding-${side}`)) || 0;
        // A frame fixed to the viewport is measured from it, as one under the top layer is:
        // it stays there when the page scrolls, and so must the clip.
        const fixed = top || style.position === 'fixed';
        const from = fixed ? frame.getBoundingClientRect() : { left: frame.offsetLeft, top: frame.offsetTop };
        // The content box, from the corner of the frame's border.
        const left = frame.clientLeft + pad('left');
        const upper = frame.clientTop + pad('top');
        inner = {
            right: frame.clientWidth - pad('left') - pad('right'),
            bottom: frame.clientHeight - pad('top') - pad('bottom'),
        };
        // A level does nothing to a frame that is neither positioned nor an item of a flex or
        // a grid container. The clip is positioned: given that level it would be lifted alone.
        const levelled = style.zIndex !== 'auto' && (style.position !== 'static' || /flex|grid/.test(around.display));
        // A frame's offsets say where it would be without a transform of its own, so the clip
        // is put there and given the same. A fixed frame's rectangle is where it ends up.
        // ponytail: so a fixed frame is followed when its transform moves it, not when it
        // scales or turns it. Following that takes its matrix, to undo it in the rectangle.
        // ponytail: a `translate` in percent is taken of the clip's own box, the frame's
        // content box, so it falls short by that share of a border and padding. Following
        // that takes it in pixels of the frame's border box.
        const own = (value: string) => (fixed ? 'none' : value);
        const [x, y] = style.transformOrigin.split(' ').map(Number.parseFloat);
        const css = {
            position: fixed ? 'fixed' : 'absolute',
            left: `${from.left + left}px`,
            top: `${from.top + upper}px`,
            width: `${inner.right}px`,
            height: `${inner.bottom}px`,
            // A frame with a level of its own would be painted over a clip that has none.
            zIndex: levelled ? style.zIndex : '',
            // Neither reaches a sibling: a frame the page hides would leave its player showing.
            visibility: style.visibility,
            opacity: style.opacity,
            transform: own(style.transform),
            translate: own(style.translate),
            rotate: own(style.rotate),
            scale: own(style.scale),
            // About the frame's own point, which is measured from the corner of its border.
            transformOrigin: `${x - left}px ${y - upper}px`,
        };
        const key = Object.values(css).join();
        if (key === covered) return false;
        covered = key;
        Object.assign(clip.style, css);
        return true;
    }

    function draw() {
        const slot = at.slot as MediaSlot;
        const hidden = !!at.hidden;
        const whole = box(slot);
        const seen = at.clip && !hidden ? meet(whole, box(at.clip)) : whole;
        Object.assign(mount.style, {
            left: `${slot.left}px`,
            top: `${slot.top}px`,
            width: `${slot.width}px`,
            height: `${slot.height}px`,
            // Hidden is see-through, and its box is left alone: an engine that finds none of a
            // frame in view, or finds it not visible, stops drawing in it, and a player may
            // then stop saying where it has got to.
            opacity: hidden ? '0' : '',
            // On the mount, which the frame inherits it from: with the frame alone ignoring
            // the pointer, the mount takes the click and the content under it never does.
            pointerEvents: hidden || at.through ? 'none' : 'auto',
        });
        // Whatever the host has put beside the frame goes unseen with it, and out of reach.
        mount.toggleAttribute('inert', hidden);
        const provider = mount.querySelector('iframe');
        if (provider) {
            // The keyboard as well as the pointer, and no more than the provider's frame.
            provider.parentElement?.toggleAttribute('inert', !!at.through);
            if (hidden || at.through) provider.setAttribute('tabindex', '-1');
            else provider.removeAttribute('tabindex');
        }

        // The host's own control: over the middle of what shows of the player when all of it
        // fits there, and otherwise in the corner of the frame, never outside it.
        const room = meet(seen, { left: 0, top: 0, ...inner });
        const fits = !hidden && room.right - room.left >= CONTROL && room.bottom - room.top >= CONTROL;
        const left = fits ? (room.left + room.right - CONTROL) / 2 : inner.right - CONTROL - CONTROL_EDGE;
        const upper = fits ? (room.top + room.bottom - CONTROL) / 2 : inner.bottom - CONTROL - CONTROL_EDGE;
        Object.assign(controls.style, { left: `${left}px`, top: `${upper}px` });
        const control = { left, top: upper, right: left + CONTROL, bottom: upper + CONTROL };

        const holes = hidden ? [] : (at.holes ?? []).map(box);
        // A host stylesheet can paint the clip itself. Only the video, and the control
        // while it is offered, may cover the lesson.
        clip.style.clipPath = outline(offered ? [...cut(seen, [...holes, control]), control] : cut(seen, holes));
    }

    /**
     * Nothing beside a fullscreen element is painted, so while the content frame is one the
     * clip goes into the top layer, which is. Shown as a popover only once the frame is
     * fullscreen: one shown before stays under it.
     */
    function layer() {
        const want = doc.fullscreenElement === frame && typeof clip.showPopover === 'function';
        if (want !== top) {
            top = want;
            if (want) {
                clip.setAttribute('popover', 'manual');
                Object.assign(clip.style, TOP_LAYER);
            } else {
                clip.removeAttribute('popover');
                for (const name of Object.keys(TOP_LAYER)) clip.style.removeProperty(name);
            }
            // Laid over the frame again, even where the frame is as it was: in the top layer
            // the clip is placed from the window, and out of it from its parent.
            covered = '';
            cover();
            if (want) clip.showPopover();
        }
        // Nothing in the top layer over a fullscreen frame takes the pointer. A control that
        // has to be pressed is given back to the page, where it can be.
        // Refused, the control is drawn all the same, and works once fullscreen ends.
        if (top && offered) doc.exitFullscreen().catch(() => {});
    }

    /** All of it every time: nothing is kept from the place before but the slot of a player that is hidden. */
    function place(next: MediaPlacement) {
        at = { ...next, slot: next.slot ?? at.slot };
        // In case a change of fullscreen went unheard.
        layer();
        draw();
    }

    cover();
    place(first);
    // On every animation frame, as the content follows its own element: a frame is moved,
    // resized, restyled and hidden by its page with no event to hear.
    let next = 0;
    const watch = () => {
        next = win.requestAnimationFrame(watch);
        if (cover()) draw();
    };
    next = win.requestAnimationFrame(watch);
    doc.addEventListener('fullscreenchange', layer);

    return {
        mount,
        /** Where the host puts a control of its own, for `offer` to show. */
        controls,
        place,
        offer(on: boolean) {
            offered = on;
            controls.style.display = on ? '' : 'none';
            draw();
            layer();
        },
        remove() {
            win.cancelAnimationFrame(next);
            doc.removeEventListener('fullscreenchange', layer);
            clip.remove();
            if (positioned) holder.style.position = position;
        },
    };
}
