import { beforeEach, describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import { MAX_HOLES } from '../protocol/messages';
import { follow, type Measured, watchSlot } from './follow';

/**
 * The host's player is drawn over the content's frame, so what the page does to the element
 * under it has to be measured and told. A DOM library lays nothing out: the page here is its
 * markup, plus where each element is, how it is styled and what is painted over what, as a
 * browser would report them. The same cases run in three real engines outside this suite.
 */
type Rect = [left: number, top: number, width: number, height: number];

let dom: JSDOM;
/** Where each element is. One that is not listed has no box. */
let rects: Map<Element, Rect>;
/** What a browser would compute for each element, where it is not the default. */
let styles: Map<Element, Record<string, string>>;
/** Paint order, topmost first. */
let stack: Element[];
/** How many times the page was asked what is at a point. */
let probes: number;

const $ = (id: string) => dom.window.document.getElementById(id) as HTMLElement;
const SLOT: Rect = [220, 120, 480, 270];
const box = ([left, top, width, height]: Rect) => ({ left, top, width, height });

/** A page 900 by 600: a video area as the question games build it, in a scrolling container. */
function page(): void {
    dom = new JSDOM(`<body>
        <div id="header"><h1 id="title">Course</h1></div>
        <div id="scroller"><div id="area">
            <div id="slot"><span id="inner"></span></div>
            <div id="protector"></div>
            <div id="panel"></div>
            <input type="button" id="close" value="Close">
            <a id="tools"><span id="icon"></span></a>
        </div></div>
        <div id="veil"></div>
    </body>`);
    const doc = dom.window.document;
    rects = new Map<Element, Rect>([
        [doc.documentElement, [0, 0, 900, 2000]],
        [doc.body, [0, 0, 900, 2000]],
        [$('scroller'), [200, 100, 600, 400]],
        [$('area'), SLOT],
        [$('slot'), SLOT],
    ]);
    styles = new Map();
    stack = [$('slot'), $('area'), $('scroller'), doc.body, doc.documentElement];
    probes = 0;

    const edges = (node: Element) => {
        const [left, top, width, height] = rects.get(node) ?? [0, 0, 0, 0];
        return { left, top, width, height, right: left + width, bottom: top + height };
    };
    dom.window.Element.prototype.getBoundingClientRect = function () {
        return edges(this) as DOMRect;
    };
    for (const [name, value] of [
        ['clientWidth', (node: Element) => (node === doc.documentElement ? 900 : edges(node).width)],
        ['clientHeight', (node: Element) => (node === doc.documentElement ? 600 : edges(node).height)],
        ['clientLeft', () => 0],
        ['clientTop', () => 0],
    ] as const) {
        Object.defineProperty(dom.window.Element.prototype, name, {
            configurable: true,
            get() {
                return value(this);
            },
        });
    }
    doc.elementsFromPoint = (x: number, y: number) => {
        probes += 1;
        return stack.filter(node => {
            const { left, top, right, bottom } = edges(node);
            return x >= left && x < right && y >= top && y < bottom;
        });
    };
    dom.window.getComputedStyle = ((node: Element) => ({
        visibility: 'visible',
        opacity: '1',
        position: 'static',
        transform: 'none',
        overflowX: 'visible',
        overflowY: 'visible',
        // What is put on this page paints, unless it says otherwise.
        backgroundColor: 'rgb(255, 255, 255)',
        backgroundImage: 'none',
        ...styles.get(node),
    })) as never;
}

/** Put something on the page, over everything that is there. */
function paint(id: string, rect: Rect, style: Record<string, string> = {}): void {
    rects.set($(id), rect);
    styles.set($(id), style);
    stack.unshift($(id));
}

const measured = (id = 'slot') => watchSlot($(id))();

beforeEach(page);

describe('where the element is', () => {
    it('is its box and all of it, with nothing over it', () => {
        expect(measured()).toEqual({ slot: box(SLOT), clip: box(SLOT) });
    });

    it('is nowhere once it has left the document', () => {
        const measure = watchSlot($('slot'));
        $('slot').remove();
        expect(measure()).toBeUndefined();
    });

    it('has no box while it, or something it is in, is not displayed', () => {
        rects.delete($('slot'));
        expect(measured()).toBeNull();
    });

    it('is the box and nothing else for a host that takes nothing else, and asks the page nothing', () => {
        paint('panel', SLOT);
        styles.set($('slot'), { visibility: 'hidden' });

        expect(watchSlot($('slot'), true)()).toEqual({ slot: box(SLOT) });
        rects.delete($('slot'));
        expect(watchSlot($('slot'), true)()).toBeNull();
        expect(probes).toBe(0);
    });
});

describe('what cannot be seen', () => {
    it('is hidden when it is not visible, or when something it is in is see-through', () => {
        styles.set($('slot'), { visibility: 'hidden' });
        expect(measured()).toEqual({ hidden: true });

        styles.set($('slot'), {});
        styles.set($('scroller'), { opacity: '0' });
        expect(measured()).toEqual({ hidden: true });
    });

    it('is hidden when something is painted over its centre', () => {
        paint('panel', [244, 120, 432, 270]);
        expect(measured()).toEqual({ hidden: true });
    });

    /** A lightbox: a layer over the whole page that can still be seen through, and is not nothing. */
    it('is hidden under a veil that only dims the page', () => {
        paint('veil', [0, 0, 900, 2000], { opacity: '0.8', position: 'fixed' });
        expect(measured()).toEqual({ hidden: true });
    });

    it('is hidden when nothing of it is left in view', () => {
        rects.set($('slot'), [220, -400, 480, 270]);
        expect(measured()).toEqual({ hidden: true });
    });
});

/** The games keep the pointer off their video with a layer over it that paints nothing. */
describe('a layer that paints nothing', () => {
    it('is looked through, and said, so that the player lets the pointer through too', () => {
        paint('protector', SLOT, { opacity: '0.00001' });
        expect(measured()).toEqual({ slot: box(SLOT), clip: box(SLOT), through: true });
    });

    it('is looked through when it is what the layer is in that paints nothing', () => {
        paint('tools', SLOT, { opacity: '0' });
        paint('icon', SLOT);
        expect(measured()).toMatchObject({ through: true });
    });

    it('does not hide what is painted under it and over the element', () => {
        paint('panel', [244, 120, 432, 270]);
        paint('protector', SLOT, { opacity: '0.00001' });
        expect(measured()).toEqual({ hidden: true });
    });

    it('is not something in the element, or the element is in', () => {
        rects.set($('inner'), SLOT);
        stack.unshift($('inner'));
        expect(measured()).toEqual({ slot: box(SLOT), clip: box(SLOT) });
    });

    /**
     * A question game keeps the box of its text slides over its video while there is no
     * slide to show: an empty box, no colour, at full opacity. Nothing of it can be seen.
     */
    describe('for having nothing to paint', () => {
        const CLEAR = { backgroundColor: 'rgba(0, 0, 0, 0)' };

        it('is looked through when it is an empty box with no colour', () => {
            paint('panel', SLOT, CLEAR);
            expect(measured()).toEqual({ slot: box(SLOT), clip: box(SLOT), through: true });
        });

        it('is looked through to what is in it, which is asked about by itself', () => {
            $('tools').appendChild(dom.window.document.createTextNode('\n   '));
            paint('tools', SLOT, CLEAR);
            expect(measured()).toMatchObject({ through: true });

            paint('icon', [400, 200, 120, 110]);
            expect(measured()).toEqual({ hidden: true });
        });

        it('is something painted over the element once it has words, a picture or a colour', () => {
            paint('panel', SLOT, CLEAR);
            $('panel').textContent = 'What does the video show?';
            expect(measured()).toEqual({ hidden: true });

            $('panel').textContent = '';
            styles.set($('panel'), { ...CLEAR, backgroundImage: 'url("slide.png")' });
            expect(measured()).toEqual({ hidden: true });

            styles.set($('panel'), { backgroundColor: 'rgba(0, 0, 0, 0.6)' });
            expect(measured()).toEqual({ hidden: true });
        });

        /** A picture, a control: what they show is not in their markup. */
        it('is something painted over the element when it is not a plain box', () => {
            paint('close', SLOT, CLEAR);
            expect(measured()).toEqual({ hidden: true });
        });
    });

    /**
     * Over a part of the element, such a layer keeps the pointer off that part and no more.
     * The player cannot be told as much, and one the learner can press is the lesser harm:
     * it may be showing the provider's own button to start it.
     */
    it('leaves the player the pointer when it is not over all that is in view of the element', () => {
        paint('protector', [320, 180, 280, 150], { opacity: '0.00001' });
        expect(measured()).toEqual({ slot: box(SLOT), clip: box(SLOT) });

        // With another under it that is over all of it, the pointer is the page's everywhere.
        page();
        paint('panel', SLOT, { backgroundColor: 'rgba(0, 0, 0, 0)' });
        paint('protector', [320, 180, 280, 150], { opacity: '0.00001' });
        expect(measured()).toEqual({ slot: box(SLOT), clip: box(SLOT), through: true });
    });
});

describe('the part of it that is in view', () => {
    it('is what the viewport leaves', () => {
        rects.set($('slot'), [220, -100, 480, 270]);
        expect(measured()).toEqual({ slot: box([220, -100, 480, 270]), clip: box([220, 0, 480, 170]) });
    });

    it('is what a container that clips leaves, to its padding box and one direction at a time', () => {
        rects.set($('slot'), [220, -15, 480, 270]);
        styles.set($('scroller'), { overflowY: 'auto' });
        // The centre of the box is cut away; the centre of what is left is not covered.
        expect(measured()).toEqual({ slot: box([220, -15, 480, 270]), clip: box([220, 100, 480, 155]) });

        rects.set($('slot'), [100, 120, 480, 270]);
        expect(measured()).toMatchObject({ clip: box([100, 120, 480, 270]) });
        styles.set($('scroller'), { overflowX: 'hidden' });
        expect(measured()).toMatchObject({ clip: box([200, 120, 380, 270]) });
    });

    it('is not cut by a container that an absolutely positioned element is not placed in', () => {
        rects.set($('area'), [220, 120, 480, 10]);
        styles.set($('area'), { overflowY: 'hidden' });
        expect(measured()).toMatchObject({ clip: box([220, 120, 480, 10]) });

        styles.set($('slot'), { position: 'absolute' });
        expect(measured()).toMatchObject({ clip: box(SLOT) });
        // Positioned itself, or transformed, it is what the element is placed in after all.
        styles.set($('area'), { overflowY: 'hidden', position: 'relative' });
        expect(measured()).toMatchObject({ clip: box([220, 120, 480, 10]) });
    });

    it('is not cut by anything when the element is fixed to the viewport', () => {
        styles.set($('slot'), { position: 'fixed' });
        styles.set($('scroller'), { overflowY: 'hidden', position: 'relative' });
        rects.set($('scroller'), [200, 100, 600, 50]);
        expect(measured()).toMatchObject({ clip: box(SLOT) });
    });

    it('ends where a header that stays put begins, and is still shown under most of it', () => {
        rects.set($('slot'), [220, -160, 480, 270]);
        paint('header', [0, 0, 900, 100], { position: 'fixed' });
        paint('title', [20, 20, 300, 40]);
        // 110px in the viewport, 100 of them under the header: the 10 that are left show.
        expect(measured()).toEqual({ slot: box([220, -160, 480, 270]), clip: box([220, 100, 480, 10]) });

        rects.set($('slot'), [220, -180, 480, 270]);
        expect(measured()).toEqual({ hidden: true });
    });

    it('ends where a footer that sticks to the bottom begins', () => {
        rects.set($('slot'), [220, 320, 480, 270]);
        paint('header', [0, 550, 900, 50], { position: 'sticky' });
        expect(measured()).toMatchObject({ clip: box([220, 320, 480, 230]) });
    });
});

describe('what is painted over a part of it', () => {
    /** The Close button of a game's intro video: over a corner of it, ten pixels in. */
    it('is cut out of the player, so that it can be seen and pressed', () => {
        paint('close', [608, 130, 82, 32]);
        expect(measured()).toEqual({
            slot: box(SLOT),
            clip: box(SLOT),
            holes: [box([608, 130, 82, 32])],
        });
    });

    it('is cut out no further than what is in view', () => {
        rects.set($('slot'), [220, -100, 480, 270]);
        paint('close', [660, -20, 82, 60]);
        expect(measured()).toMatchObject({ clip: box([220, 0, 480, 170]), holes: [box([660, 0, 40, 40])] });
    });

    it('is cut out under a layer that paints nothing, too', () => {
        paint('close', [608, 130, 82, 32]);
        paint('protector', SLOT, { opacity: '0.00001' });
        expect(measured()).toMatchObject({ through: true, holes: [box([608, 130, 82, 32])] });
    });

    /** A bar with its buttons is one thing, however many of its parts are met. */
    it('is cut out whole, by the box of what it is part of', () => {
        paint('tools', [600, 340, 90, 40]);
        paint('icon', [610, 348, 24, 24]);
        expect(measured()).toMatchObject({ holes: [box([600, 340, 90, 40])] });
    });

    it('is not taken for a box that would be over the centre, where nothing is', () => {
        // A layer over all of it that takes no pointer, with one button that does.
        rects.set($('tools'), SLOT);
        paint('icon', [610, 348, 24, 24]);
        expect(measured()).toMatchObject({ holes: [box([610, 348, 24, 24])] });
    });

    /** The buttons a theme fixes to the window are in a box with no height: fixed, they are not in its flow. */
    it('is cut out by itself where it is not inside the box of what it is part of', () => {
        rects.set($('tools'), [0, 580, 900, 0]);
        paint('icon', [660, 130, 40, 40], { position: 'fixed' });
        expect(measured()).toMatchObject({ holes: [box([660, 130, 40, 40])] });
    });

    it('is a narrow thing fixed over its edge as well: only a bar as wide as what is left cuts it short', () => {
        paint('header', [440, 110, 40, 40], { position: 'fixed' });
        expect(measured()).toMatchObject({ clip: box(SLOT), holes: [box([440, 120, 40, 30])] });
    });

    /**
     * A round button a theme fixes beside the text, with the video scrolled under the side of
     * it: what is over a part of the element crosses an edge of what is in view, and is met
     * there however little of it reaches in.
     */
    it.each([
        ['right', [690, 200, 40, 40], [690, 200, 10, 40]],
        ['left', [190, 200, 40, 40], [220, 200, 10, 40]],
        ['top', [400, 90, 40, 40], [400, 120, 40, 10]],
        ['bottom', [400, 380, 40, 40], [400, 380, 40, 10]],
    ] as [string, Rect, Rect][])('is cut out when only a strip of it is over the %s edge', (_edge, button, strip) => {
        paint('icon', button, { position: 'fixed' });
        expect(measured()).toEqual({ slot: box(SLOT), clip: box(SLOT), holes: [box(strip)] });
    });

    it(`is at most ${MAX_HOLES} things`, () => {
        const doc = dom.window.document;
        for (let n = 0; n < MAX_HOLES + 2; n++) {
            const dot = doc.createElement('i');
            $('area').appendChild(dot);
            rects.set(dot, [224 + n * 48, 124, 30, 30]);
            stack.unshift(dot);
        }
        expect((measured() as { holes: unknown[] }).holes).toHaveLength(MAX_HOLES);
    });

    /**
     * Asking the page about every point at once costs a frame its time, five times a second.
     * A row or so of them a frame comes to the same look, and to nothing anyone can feel.
     */
    it('is looked for a few points a frame, and all of it every fifth of a second', () => {
        const measure = watchSlot($('slot'));
        measure(1000);
        const all = probes;
        paint('tools', [230, 330, 60, 40]);

        let most = 0;
        let found = 0;
        for (let now = 1016; now <= 1200; now += 16) {
            const before = probes;
            if ((measure(now) as { holes?: unknown }).holes) found ||= now;
            most = Math.max(most, probes - before);
        }
        // The centre and the two edges, and a row or two of twenty points.
        expect(most).toBeLessThan(all / 4);
        expect(found).toBeGreaterThan(1016);
        expect(measure(1200)).toMatchObject({ holes: [box([230, 330, 60, 40])] });
    });

    /** An open measures before any frame, with no time to give: the frames are timed by the page's clock. */
    it('is not looked for all over again at the first frame after an open', () => {
        const measure = watchSlot($('slot'));
        measure();
        const all = probes;
        measure(5000);
        expect(probes - all).toBeLessThan(all / 4);
    });

    it('is followed where it goes on every frame, and let go of when the look that follows does not find it', () => {
        paint('close', [608, 130, 82, 32]);
        const measure = watchSlot($('slot'));
        measure(1000);

        rects.set($('close'), [608, 150, 82, 32]);
        expect(measure(1016)).toMatchObject({ holes: [box([608, 150, 82, 32])] });
        // Gone from the page: nothing is cut out for it, though nobody has looked again.
        rects.delete($('close'));
        expect(measure(1032)).not.toHaveProperty('holes');

        // Still on the page, and under the element now: it takes the next look to know.
        rects.set($('close'), [608, 150, 82, 32]);
        stack.splice(stack.indexOf($('close')), 1);
        stack.push($('close'));
        expect(measure(1048)).toHaveProperty('holes');
        for (let now = 1064; now <= 1500; now += 16) measure(now);
        expect(measure(1516)).not.toHaveProperty('holes');
    });

    /** Scrolled under a button that stays put: the button must not wait a fifth of a second. */
    it('is looked for four times as fast while what is in view of the element is changing', () => {
        const measure = watchSlot($('slot'));
        measure(1000);
        paint('tools', [230, 330, 60, 40], { position: 'fixed' });
        let top = 120;
        let found = 0;
        for (let now = 1016; now <= 1200 && !found; now += 16) {
            rects.set($('slot'), [220, --top, 480, 270]);
            if ((measure(now) as { holes?: unknown }).holes) found = now;
        }

        expect(found).toBeGreaterThan(1016);
        expect(found).toBeLessThanOrEqual(1064);
    });
});

describe('following it', () => {
    let frames: ((now: number) => void)[];
    let cancelled: number[];
    let sent: Measured[];

    beforeEach(() => {
        frames = [];
        cancelled = [];
        sent = [];
        Object.assign(dom.window, {
            requestAnimationFrame: (callback: (now: number) => void) => frames.push(callback),
            cancelAnimationFrame: (id: number) => cancelled.push(id),
        });
    });

    /** Run the frame that was asked for last. */
    const frame = (now: number) => frames[frames.length - 1](now);

    it('measures on every frame, and says only what changed', () => {
        const measure = watchSlot($('slot'));
        follow($('slot'), measure, placed => sent.push(placed), measure());
        expect(frames).toHaveLength(1);

        frame(16);
        frame(32);
        expect(sent).toEqual([]);
        expect(frames).toHaveLength(3);

        // A menu closes: the element moves, its size does not, and no event says so.
        rects.set($('slot'), [20, 120, 480, 270]);
        frame(48);
        frame(64);
        expect(sent).toEqual([{ slot: box([20, 120, 480, 270]), clip: box([20, 120, 480, 270]) }]);

        rects.delete($('slot'));
        frame(80);
        $('slot').remove();
        frame(96);
        expect(sent.slice(1)).toEqual([null, undefined]);
    });

    it('says where it is at the first frame when nobody was told', () => {
        follow($('slot'), watchSlot($('slot')), placed => sent.push(placed));
        frame(16);
        expect(sent).toHaveLength(1);
    });

    it('stops when it is told to, also by what it is telling', () => {
        const stop = follow($('slot'), watchSlot($('slot')), () => stop());
        frame(16);
        // The frame it had asked for by then is the one that was taken back.
        expect(cancelled).toEqual([frames.length]);
    });
});
