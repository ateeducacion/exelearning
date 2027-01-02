import { afterEach, describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import { inlinePlayer } from './inline-player';

const slot = { left: 0, top: 10, width: 400, height: 236 };

/** A host page: a wrapper, and in it the content frame, 520 by 300 with a border of 2 and 3. */
let open: JSDOM | undefined;
/** The next animation frame of the host page, which is when the player looks at the frame again. */
let painted = () => {};
let watching = true;
let width = 520;
let offsetTop = 20;

function page(html = '<div style="position:static"><iframe></iframe></div>') {
    open = new JSDOM(html);
    const { window } = open;
    const frame = window.document.querySelector('iframe')!;
    watching = true;
    width = 520;
    offsetTop = 20;
    Object.assign(window, {
        requestAnimationFrame: (callback: () => void) => {
            painted = callback;
            return 7;
        },
        cancelAnimationFrame: (handle: number) => {
            if (handle === 7) watching = false;
        },
    });
    Object.defineProperties(frame, {
        offsetLeft: { value: 10 },
        offsetTop: { get: () => offsetTop },
        clientLeft: { value: 2 },
        clientTop: { value: 3 },
        clientWidth: { get: () => width },
        clientHeight: { value: 300 },
    });
    return { window, frame, parent: frame.parentElement! };
}

afterEach(() => {
    open?.window.close();
    open = undefined;
});

/**
 * Whether the clip leaves a point of the frame showing: the rule a browser fills a polygon
 * by, so that a test says what is seen and not how the outline happens to be written.
 */
function shows(clip: HTMLElement, x: number, y: number): boolean {
    const points = clip.style.clipPath
        .slice('polygon('.length, -1)
        .split(',')
        .map(pair => pair.trim().split(' ').map(Number.parseFloat));
    let turns = 0;
    points.forEach(([x1, y1], index) => {
        const [x2, y2] = points[(index + 1) % points.length];
        if (y1 <= y === y2 <= y) return;
        if (x1 + ((y - y1) / (y2 - y1)) * (x2 - x1) > x) turns += y2 > y1 ? 1 : -1;
    });
    return turns !== 0;
}

/** The player's frame where the panel puts it: in an element of its own, inside the mount. */
function mountProvider(mount: HTMLElement) {
    const holder = mount.ownerDocument.createElement('div');
    const provider = mount.ownerDocument.createElement('iframe');
    holder.appendChild(provider);
    mount.appendChild(holder);
    return { holder, provider };
}

describe('inline player', () => {
    it('clips all placement to the frame content box and restores the host on close', () => {
        const { frame, parent } = page();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;
        expect(parent.style.position).toBe('relative');
        // A polygon: every engine that clips at all takes one, and one it did not would clip nothing.
        expect(clip.style.clipPath).toBe('polygon(0px 10px, 400px 10px, 400px 246px, 0px 246px, 0px 10px)');
        expect(clip.style.overflow).toBe('clip');
        expect(clip.style.contain).toBe('paint');
        expect(clip.style.pointerEvents).toBe('none');
        expect(clip.style.left).toBe('12px');
        expect(clip.style.top).toBe('23px');
        expect(clip.style.height).toBe('300px');
        expect(clip.style.width).toBe('520px');
        player.place({ slot: { left: -100, top: -50, width: 8192, height: 8192 } });
        expect(clip.style.left).toBe('12px');
        expect(clip.style.width).toBe('520px');
        expect(shows(clip, -99, -49)).toBe(true);
        expect(shows(clip, 8091, 8141)).toBe(true);
        expect(player.mount.style.left).toBe('-100px');
        width = 320;
        painted();
        expect(clip.style.width).toBe('320px');
        player.remove();
        expect(clip.isConnected).toBe(false);
        expect(watching).toBe(false);
        expect(parent.style.position).toBe('static');
        expect(frame.isConnected).toBe(true);
    });

    it('preserves the panel fallback without a host element', () => {
        const { frame } = page('<iframe></iframe>');
        frame.remove();
        expect(inlinePlayer(frame, { slot })).toBeUndefined();
    });
});

/**
 * The player is a box of the host page beside the content frame, and the host page does to
 * the frame what it likes: none of it fires an event, so the frame is looked at again on
 * every animation frame.
 */
describe('what the host page does to the content frame', () => {
    it('keeps the player to the content box of a frame that has padding', () => {
        const { frame } = page('<div><iframe style="padding:22px 26px 4px 6px"></iframe></div>');
        const clip = inlinePlayer(frame, { slot })!.mount.parentElement!;

        expect(clip.style).toMatchObject({ left: '18px', top: '45px', width: '488px', height: '274px' });
    });

    it('moves the player with a frame that moves while nothing changes size', () => {
        const { frame } = page();
        const clip = inlinePlayer(frame, { slot })!.mount.parentElement!;

        offsetTop = 110;
        painted();

        expect(clip.style.top).toBe('113px');
    });

    it('paints the player at the level of a frame that was given one', () => {
        const { frame } = page('<div><iframe style="position:relative;z-index:2"></iframe></div>');
        const clip = inlinePlayer(frame, { slot })!.mount.parentElement!;
        expect(clip.style.zIndex).toBe('2');

        frame.style.zIndex = '';
        painted();
        expect(clip.style.zIndex).toBe('');
    });

    /** The clip is positioned, so a level always lifts it: over a header of the page the frame stays under. */
    it('takes no level from a frame the level does nothing to, one that is not positioned', () => {
        const { frame, parent } = page('<div><iframe style="position:static;z-index:20"></iframe></div>');
        const clip = inlinePlayer(frame, { slot })!.mount.parentElement!;
        expect(clip.style.zIndex).toBe('');

        // An item of a flex or a grid container has its level without being positioned.
        parent.style.display = 'inline-grid';
        painted();
        expect(clip.style.zIndex).toBe('20');
    });

    it('moves, turns and scales the player as the page does the frame, about the same point', () => {
        const { frame } = page(
            '<div><iframe style="transform:translate(40px, 30px) scale(0.5);transform-origin:262px 153px"></iframe></div>',
        );
        const clip = inlinePlayer(frame, { slot })!.mount.parentElement!;
        // Placed where the frame would be without it, which is all the frame's offsets say, and
        // then given the same. The point is the frame's, measured from the box the clip is over.
        expect(clip.style).toMatchObject({
            left: '12px',
            top: '23px',
            transform: 'translate(40px, 30px) scale(0.5)',
            transformOrigin: '260px 150px',
        });

        frame.style.transform = '';
        frame.style.translate = '40px 30px';
        painted();
        expect(clip.style).toMatchObject({ transform: 'none', translate: '40px 30px' });
    });

    it('measures a frame fixed to the viewport from the viewport, where it stays', () => {
        const { frame } = page('<div><iframe style="position:fixed"></iframe></div>');
        frame.getBoundingClientRect = () => ({ left: 16, top: 36 }) as DOMRect;
        const clip = inlinePlayer(frame, { slot })!.mount.parentElement!;

        expect(clip.style).toMatchObject({ position: 'fixed', left: '18px', top: '39px' });
    });

    /** A dialog centred with `translate(-50%, -50%)`: its rectangle is where it ends up. */
    it('does not move the player twice with a fixed frame, whose rectangle has its transform in it', () => {
        const { frame } = page('<div><iframe style="position:fixed;transform:translate(-50%, -50%)"></iframe></div>');
        frame.getBoundingClientRect = () => ({ left: 16, top: 36 }) as DOMRect;
        const clip = inlinePlayer(frame, { slot })!.mount.parentElement!;

        expect(clip.style).toMatchObject({ position: 'fixed', left: '18px', top: '39px', transform: 'none' });
    });

    it('hides the player with a frame the page hides, and shows it with it again', () => {
        const { frame } = page();
        const clip = inlinePlayer(frame, { slot })!.mount.parentElement!;

        frame.style.visibility = 'hidden';
        painted();
        expect(clip.style.visibility).toBe('hidden');

        frame.style.visibility = '';
        frame.style.opacity = '0';
        painted();
        expect(clip.style).toMatchObject({ visibility: 'visible', opacity: '0' });
    });

    it('draws the host’s control inside the content box of a frame that has padding', () => {
        const { frame } = page('<div><iframe style="padding:10px 30px"></iframe></div>');
        const player = inlinePlayer(frame, { hidden: true })!;

        player.offer(true);

        // The corner of what the course is drawn in: 460 by 280.
        expect(player.controls.style).toMatchObject({ left: '404px', top: '224px' });
    });
});

/**
 * A `place` says all there is to say, every time: where the player is, how much of that
 * the content's own scrolling leaves in view, and what the content paints over it.
 */
describe('what shows of the player', () => {
    const at = { left: 100, top: 50, width: 300, height: 200 };

    it('is the part of its slot that the content’s scrolling leaves in view, and the player stays whole behind it', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;

        player.place({ slot: at, clip: { left: 0, top: 120, width: 250, height: 400 } });

        expect(player.mount.style).toMatchObject({ left: '100px', top: '50px', width: '300px', height: '200px' });
        expect(shows(clip, 200, 200)).toBe(true);
        expect(shows(clip, 200, 100)).toBe(false);
        expect(shows(clip, 300, 200)).toBe(false);
        // Never more than the slot, whatever the clip says.
        expect(shows(clip, 50, 200)).toBe(false);
        expect(shows(clip, 200, 300)).toBe(false);

        // Nothing is kept from one place to the next.
        player.place({ slot: at });
        expect(shows(clip, 200, 100)).toBe(true);
        expect(shows(clip, 300, 200)).toBe(true);
    });

    it('has what the content paints over it cut out', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;

        player.place({
            slot: at,
            holes: [
                { left: 340, top: 50, width: 60, height: 30 },
                { left: 150, top: 100, width: 100, height: 100 },
            ],
        });

        expect(shows(clip, 370, 65)).toBe(false);
        expect(shows(clip, 200, 150)).toBe(false);
        // All round them the player shows: beside, above, below, and between the two.
        for (const [x, y] of [
            [320, 65],
            [370, 90],
            [120, 150],
            [300, 150],
            [200, 70],
            [200, 230],
            [300, 90],
        ]) {
            expect(shows(clip, x, y)).toBe(true);
        }
        expect(shows(clip, 90, 150)).toBe(false);

        player.place({ slot: at });
        expect(shows(clip, 370, 65)).toBe(true);
        expect(shows(clip, 200, 150)).toBe(true);
    });

    /** A button and the dialog it is in are two rectangles, one inside the other. */
    it('cuts out all of two holes that overlap, the part they share included', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;

        player.place({
            slot: at,
            holes: [
                { left: 150, top: 100, width: 100, height: 100 },
                { left: 200, top: 150, width: 100, height: 60 },
                { left: 170, top: 120, width: 20, height: 20 },
            ],
        });

        for (const [x, y] of [
            [160, 110],
            [225, 175],
            [280, 200],
            [180, 130],
        ]) {
            expect(shows(clip, x, y)).toBe(false);
        }
        expect(shows(clip, 280, 120)).toBe(true);
        expect(shows(clip, 160, 205)).toBe(true);
    });

    it('shows nothing outside the slot for a hole that reaches beyond it, or lies outside it', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;

        player.place({
            slot: at,
            clip: { left: 100, top: 50, width: 300, height: 150 },
            holes: [
                { left: 50, top: 20, width: 100, height: 100 },
                { left: 350, top: 180, width: 200, height: 200 },
                { left: 600, top: 400, width: 50, height: 50 },
            ],
        });

        // The part of each hole that is over the player is cut out of it.
        expect(shows(clip, 120, 80)).toBe(false);
        expect(shows(clip, 380, 190)).toBe(false);
        // The rest of it is over nothing, and stays nothing.
        expect(shows(clip, 70, 40)).toBe(false);
        expect(shows(clip, 380, 220)).toBe(false);
        expect(shows(clip, 450, 300)).toBe(false);
        expect(shows(clip, 620, 420)).toBe(false);
        expect(shows(clip, 250, 120)).toBe(true);
    });

    it('shows nothing of a slot its clip does not meet', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;

        player.place({ slot: at, clip: { left: 500, top: 0, width: 10, height: 10 } });

        expect(shows(clip, 200, 150)).toBe(false);
        expect(shows(clip, 505, 5)).toBe(false);
    });
});

/**
 * A game loads the video of a question before it shows where the video goes, and a
 * question that is only heard never shows it. The player is there and playing all the same.
 */
describe('a player that is not to be seen', () => {
    it('keeps its frame and its box, paints nothing, and is out of reach of pointer and keyboard', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;
        const { provider } = mountProvider(player.mount);

        player.place({ hidden: true });

        expect(provider.isConnected).toBe(true);
        // See-through and whole: an engine that finds none of a frame in view stops drawing in it.
        expect(player.mount.style.opacity).toBe('0');
        expect(player.mount.style).toMatchObject({ left: '0px', top: '10px', width: '400px', height: '236px' });
        expect(shows(clip, 200, 100)).toBe(true);
        expect(player.mount.style.pointerEvents).toBe('none');
        expect(player.mount.hasAttribute('inert')).toBe(true);
        expect(provider.getAttribute('tabindex')).toBe('-1');
    });

    it('is shown by the first place that does not hide it, where that place says', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const { provider } = mountProvider(player.mount);
        player.place({ hidden: true, slot: { left: 5, top: 6, width: 70, height: 80 } });
        expect(player.mount.style).toMatchObject({ left: '5px', top: '6px', opacity: '0' });

        player.place({ slot: { left: 30, top: 40, width: 320, height: 180 } });

        expect(player.mount.style).toMatchObject({ left: '30px', top: '40px', width: '320px', height: '180px' });
        expect(player.mount.style.opacity).toBe('');
        expect(player.mount.style.pointerEvents).toBe('auto');
        expect(player.mount.hasAttribute('inert')).toBe(false);
        expect(provider.hasAttribute('tabindex')).toBe(false);
    });

    it('can be opened so, with a box of its own until the content says where it goes', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { hidden: true })!;

        expect(player.mount.style).toMatchObject({ width: '640px', height: '360px', opacity: '0' });
        expect(player.mount.hasAttribute('inert')).toBe(true);

        player.place({ slot });
        expect(player.mount.style).toMatchObject({ top: '10px', width: '400px', height: '236px', opacity: '' });
    });

    it('ignores what a hidden place says is cut out of it', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;

        player.place({ hidden: true, slot, clip: { left: 0, top: 10, width: 10, height: 10 }, holes: [slot] });

        expect(shows(clip, 200, 100)).toBe(true);
    });
});

/**
 * The games lay a see-through layer over their video so that a click on it is theirs. The
 * player is outside the content, over that layer, and has to let the click by.
 */
describe('a player the content has a see-through layer over', () => {
    it('lets the pointer by, and keeps the keyboard out of the provider’s frame', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const { holder, provider } = mountProvider(player.mount);

        player.place({ slot, through: true });

        // On the mount: with the frame alone ignoring the pointer, the mount would take the click.
        expect(player.mount.style.pointerEvents).toBe('none');
        expect(holder.hasAttribute('inert')).toBe(true);
        expect(provider.getAttribute('tabindex')).toBe('-1');
        // Only the frame's own element: a bar of the host's beside it stays in reach.
        expect(player.mount.hasAttribute('inert')).toBe(false);
        expect(player.mount.style.opacity).toBe('');
    });

    it('gives the player back to the learner at the next place that does not say so', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const { holder, provider } = mountProvider(player.mount);
        player.place({ slot, through: true });

        player.place({ slot });

        expect(player.mount.style.pointerEvents).toBe('auto');
        expect(holder.hasAttribute('inert')).toBe(false);
        expect(provider.hasAttribute('tabindex')).toBe(false);
    });
});

/**
 * Where the host's own Play control goes. It is a control of the trusted page in a place
 * the content chose, so it is only ever inside the frame, and only where the player shows.
 */
describe('the place of the host’s own control', () => {
    it('is nowhere until it is offered, and nowhere again once withdrawn', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;

        expect(player.controls.parentElement).toBe(clip);
        expect(player.controls.style.display).toBe('none');

        player.offer(true);
        expect(player.controls.style.display).toBe('');
        expect(player.controls.style.pointerEvents).toBe('auto');

        player.offer(false);
        expect(player.controls.style.display).toBe('none');
    });

    it('is the middle of what shows of the player, when all of the control fits there', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot: { left: 100, top: 50, width: 300, height: 200 } })!;
        player.offer(true);

        expect(player.controls.style).toMatchObject({ left: '226px', top: '126px', width: '48px', height: '48px' });

        // Half of the slot is scrolled out of the content's view, and some of the rest is outside the frame.
        player.place({
            slot: { left: 300, top: 50, width: 400, height: 200 },
            clip: { left: 400, top: 50, width: 300, height: 200 },
        });
        // What shows is 400 to 520 across: the frame is 520 wide.
        expect(player.controls.style).toMatchObject({ left: '436px', top: '126px' });
    });

    it('is the bottom right corner of the frame for a player that is hidden, or too small to hold it', () => {
        const { frame } = page();
        const player = inlinePlayer(frame, { slot: { left: 100, top: 50, width: 300, height: 40 } })!;
        const clip = player.mount.parentElement!;
        player.offer(true);

        expect(player.controls.style).toMatchObject({ left: '464px', top: '244px' });
        // The clip that keeps everything else of the host's off the lesson lets it show.
        expect(shows(clip, 488, 268)).toBe(true);
        expect(shows(clip, 450, 268)).toBe(false);

        player.place({ slot: { left: 100, top: 50, width: 300, height: 200 } });
        expect(player.controls.style).toMatchObject({ left: '226px', top: '126px' });

        player.place({ hidden: true });
        expect(player.controls.style).toMatchObject({ left: '464px', top: '244px' });
        expect(shows(clip, 488, 268)).toBe(true);

        // The corner moves with the frame.
        width = 320;
        painted();
        expect(player.controls.style.left).toBe('264px');

        player.offer(false);
        expect(shows(clip, 288, 268)).toBe(false);
    });

    it('shows through a hole the content cut where it is', () => {
        const { frame } = page();
        const at = { left: 100, top: 50, width: 300, height: 200 };
        const player = inlinePlayer(frame, { slot: at })!;
        const clip = player.mount.parentElement!;
        player.place({ slot: at, holes: [{ left: 200, top: 100, width: 100, height: 100 }] });
        expect(shows(clip, 250, 150)).toBe(false);

        player.offer(true);

        expect(shows(clip, 250, 150)).toBe(true);
        expect(shows(clip, 210, 110)).toBe(false);
    });
});

/**
 * A game puts itself in fullscreen. The fullscreen element of the host page is then the
 * content frame, and nothing beside it is painted: the player has to go into the top layer,
 * over the frame, and come back out when the frame is no longer the whole screen.
 */
describe('while the content frame is the fullscreen element', () => {
    let fullscreen: Element | null;
    let shown: Element[];
    let left: number;

    function fullscreenPage(support = true) {
        const made = page();
        const { window, frame } = made;
        fullscreen = null;
        shown = [];
        left = 0;
        Object.defineProperty(window.document, 'fullscreenElement', { get: () => fullscreen });
        Object.assign(window.document, {
            exitFullscreen: () => {
                left += 1;
                return Promise.reject(new Error('not now'));
            },
        });
        if (support) {
            Object.assign(window.HTMLElement.prototype, {
                showPopover(this: Element) {
                    shown.push(this);
                },
            });
        }
        // Fullscreen, the frame is the whole viewport; its place in the wrapper says nothing.
        frame.getBoundingClientRect = () => ({ left: 0, top: 0 }) as DOMRect;
        const change = (element: Element | null) => {
            fullscreen = element;
            window.document.dispatchEvent(new window.Event('fullscreenchange'));
        };
        return { ...made, change };
    }

    it('puts the player in the top layer, with none of the box a browser gives a popover', () => {
        const { frame, change } = fullscreenPage();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;
        expect(clip.hasAttribute('popover')).toBe(false);

        change(frame);

        expect(clip.getAttribute('popover')).toBe('manual');
        expect(shown).toEqual([clip]);
        expect(clip.style).toMatchObject({
            position: 'fixed',
            margin: '0px',
            padding: '0px',
            right: 'auto',
            bottom: 'auto',
        });
        expect(clip.style.borderWidth).toBe('0px');
        // Measured against the viewport, as a fixed box is.
        expect(clip.style.left).toBe('2px');
        expect(clip.style.top).toBe('3px');
        expect(player.mount.style.top).toBe('10px');
    });

    it('takes it out again when the frame is no longer fullscreen, back where it was', () => {
        const { frame, change } = fullscreenPage();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;
        change(frame);

        change(null);

        expect(clip.hasAttribute('popover')).toBe(false);
        expect(clip.style).toMatchObject({ position: 'absolute', margin: '', padding: '', right: '', bottom: '' });
        expect(clip.style.borderWidth).toBe('');
        expect(clip.style.left).toBe('12px');
        expect(clip.style.top).toBe('23px');
        expect(shown).toHaveLength(1);

        change(frame);
        expect(shown).toHaveLength(2);
    });

    it('does so for a video that opens while the game is already fullscreen', () => {
        const { frame } = fullscreenPage();
        fullscreen = frame;

        const player = inlinePlayer(frame, { slot })!;

        expect(shown).toEqual([player.mount.parentElement!]);
    });

    /** The host's own fullscreen has the wrapper as its element: the player is inside it already. */
    it('leaves the player where it is when it is the host’s wrapper that is fullscreen', () => {
        const { frame, parent, change } = fullscreenPage();
        const player = inlinePlayer(frame, { slot })!;

        change(parent);

        expect(shown).toEqual([]);
        expect(player.mount.parentElement!.style.position).toBe('absolute');
    });

    it('makes the wrapper what the player is placed in once the wrapper stops being fullscreen', () => {
        // A browser positions a fullscreen element by itself, and no longer when that ends.
        const { frame, parent } = page('<style>.full{position:fixed}</style><div class="full"><iframe></iframe></div>');
        const player = inlinePlayer(frame, { slot })!;
        expect(parent.style.position).toBe('');
        parent.className = '';
        painted();
        expect(parent.style.position).toBe('relative');
        player.remove();
        expect(parent.style.position).toBe('');
    });

    it('looks again at every place, in case the change went unheard', () => {
        const { frame } = fullscreenPage();
        const player = inlinePlayer(frame, { slot })!;
        const clip = player.mount.parentElement!;

        fullscreen = frame;
        player.place({ slot });
        expect(clip.getAttribute('popover')).toBe('manual');

        fullscreen = null;
        player.place({ slot });
        expect(clip.hasAttribute('popover')).toBe(false);
    });

    it('does nothing in a browser that has no top layer to offer', () => {
        const { frame, change } = fullscreenPage(false);
        const player = inlinePlayer(frame, { slot })!;

        change(frame);

        expect(player.mount.parentElement!.hasAttribute('popover')).toBe(false);
        expect(player.mount.parentElement!.style.position).toBe('absolute');
    });

    it('stops listening once the player is gone', () => {
        const { frame, change } = fullscreenPage();
        const player = inlinePlayer(frame, { slot })!;
        player.remove();

        change(frame);

        expect(shown).toEqual([]);
    });

    /**
     * Nothing in the top layer over a fullscreen frame takes the pointer, in any engine. A
     * control that has to be pressed is no use there, so the frame is taken out of fullscreen.
     */
    it('leaves fullscreen when the host’s control is offered, and when fullscreen starts under one', () => {
        const { frame, change } = fullscreenPage();
        const player = inlinePlayer(frame, { slot })!;

        change(frame);
        expect(left).toBe(0);
        player.offer(true);
        expect(left).toBe(1);

        change(null);
        change(frame);
        expect(left).toBe(2);

        player.offer(false);
        change(null);
        change(frame);
        expect(left).toBe(2);
    });

    it('leaves a fullscreen of the host’s own alone when the control is offered', () => {
        const { frame, parent, change } = fullscreenPage();
        const player = inlinePlayer(frame, { slot })!;
        change(parent);

        player.offer(true);

        expect(left).toBe(0);
    });
});
