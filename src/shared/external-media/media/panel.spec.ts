import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import { createMediaPanel, PANEL_OPEN_ATTR, type MediaPanel } from './panel';

/**
 * The non-modal surface. It has almost no logic, which is the point of it — so what is
 * worth pinning is what it must NOT do (cover the page, hide around a question) and the
 * two controls a learner depends on: close, and the Play the browser may demand.
 */
interface StubNode {
    tag: string;
    attrs: Record<string, string>;
    style: Record<string, string>;
    className: string;
    textContent: string;
    hidden: boolean;
    children: StubNode[];
    listeners: Record<string, ((event?: unknown) => void)[]>;
    removed: boolean;
    focused: number;
}

function node(tag: string): StubNode {
    const created = {
        tag,
        attrs: {} as Record<string, string>,
        style: {} as Record<string, string>,
        className: '',
        textContent: '',
        hidden: false,
        children: [] as StubNode[],
        listeners: {} as Record<string, ((event?: unknown) => void)[]>,
        removed: false,
        focused: 0,
        focus() {
            created.focused += 1;
        },
        setAttribute(name: string, value: string) {
            created.attrs[name] = value;
        },
        removeAttribute(name: string) {
            delete created.attrs[name];
        },
        addEventListener(type: string, fn: (event?: unknown) => void) {
            created.listeners[type] = [...(created.listeners[type] ?? []), fn];
        },
        appendChild(child: StubNode) {
            created.children.push(child);
        },
        remove() {
            created.removed = true;
        },
    };
    return created;
}

let mount: StubNode;
let body: StubNode;
let content: StubNode;
let closes: number;
let panel: MediaPanel;

const section = () => mount.children[0];
const find = (className: string): StubNode => {
    const walk = (from: StubNode): StubNode | undefined =>
        from.className === className ? from : from.children.map(walk).find(Boolean);
    return walk(mount) as StubNode;
};
const click = (className: string) => find(className).listeners.click.forEach(fn => fn());

function open(options: { floating?: boolean; link?: string; message?: string } = {}): void {
    panel = createMediaPanel({
        doc: { createElement: node, body } as never,
        mount: options.floating ? undefined : (mount as never),
        link: options.link,
        message: options.message,
        returnFocus: content as never,
        translate: key => `t(${key})`,
        onClose: () => {
            closes += 1;
        },
    });
}

beforeEach(() => {
    mount = node('div');
    body = node('body');
    content = node('iframe');
    closes = 0;
    open();
});

describe('the surface', () => {
    it('mounts a named region into the host’s own container, not a dialog over the page', () => {
        expect(section().tag).toBe('section');
        expect(section().attrs.role).toBe('region');
        expect(section().attrs['aria-label']).toBe('t(Video player)');
        expect(mount.attrs[PANEL_OPEN_ATTR]).toBe('true');
    });

    it('gives the player a body with a ratio of its own', () => {
        expect(panel.body()).toBe(find('exe-media-panel__body') as never);
        expect(find('exe-media-panel__body').style.aspectRatio).toBe('16 / 9');
    });

    it('translates every visible string', () => {
        expect(find('exe-media-panel__close').attrs['aria-label']).toBe('t(Close video)');
        expect(find('exe-media-panel__play').textContent).toBe('t(Play video)');
    });

    /**
     * The content has a link too, but a tab opened from inside a sandbox inherits the
     * sandbox, and a provider's own page does not survive that. This one is on the host page.
     */
    it('offers the same thing on a page of its own, from here', () => {
        expect(find('exe-media-panel__link')).toBeUndefined();

        mount = node('div');
        open({ link: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ' });

        const link = find('exe-media-panel__link');
        expect(link.tag).toBe('a');
        expect(link.attrs).toMatchObject({
            href: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ',
            target: '_blank',
            rel: 'noopener noreferrer',
        });
        expect(link.textContent).toBe('t(Open in a new window)');
    });

    /** One player takes a game's next video, and the link has to lead to that one. */
    it('can be given another page to link to, and has nothing to change where it links to none', () => {
        expect(() => panel.relink('https://www.youtube.com/watch?v=M7lc1UVf-VE')).not.toThrow();
        expect(find('exe-media-panel__link')).toBeUndefined();

        mount = node('div');
        open({ link: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ' });
        panel.relink('https://www.youtube.com/watch?v=M7lc1UVf-VE');
        expect(find('exe-media-panel__link').attrs.href).toBe('https://www.youtube.com/watch?v=M7lc1UVf-VE');
    });

    it('is not the content’s own place, and says so', () => {
        expect(panel.inline).toBe(false);
    });

    it('can say why there is nothing to show, in place of a player', () => {
        mount = node('div');
        open({ message: 'Not here.', link: 'https://maps.example/embed' });

        expect(find('exe-media-panel__status').textContent).toBe('Not here.');
        expect(find('exe-media-panel__status').attrs.role).toBe('status');
        expect(find('exe-media-panel__body')).toBeUndefined();
        expect(find('exe-media-panel__link').attrs.href).toBe('https://maps.example/embed');
    });

    /** Nothing to hide and show: the question is in the content, the video is beside it. */
    it('has nothing to hide it with', () => {
        expect(panel).not.toHaveProperty('hide');
        expect(panel).not.toHaveProperty('show');
    });

    /** Where a keyboard user is taken when the video they asked for opens somewhere else. */
    it('can be given focus, as a region and not as a control', () => {
        panel.focus();

        expect(section().attrs.tabindex).toBe('-1');
        expect(section().focused).toBe(1);
    });
});

/**
 * A host with nowhere of its own to put the player still gets one: a small box in a
 * corner of the page. Never a dialog — a modal one would make the content inert, and the
 * content is where the questions are.
 */
describe('with no container of the host’s own', () => {
    beforeEach(() => open({ floating: true }));

    const box = () => body.children[0];

    it('floats in a corner of the page, over nothing it could not be moved off', () => {
        expect(box().className).toBe('exe-media-float');
        expect(box().style.position).toBe('fixed');
        expect(box().attrs[PANEL_OPEN_ATTR]).toBe('true');
        expect(box().children[0].tag).toBe('section');
        expect(box().children[0].attrs.role).toBe('region');
    });

    it('takes its box away when it closes', () => {
        panel.close();

        expect(box().removed).toBe(true);
        expect(closes).toBe(1);
    });
});

describe('closing', () => {
    it('removes the panel and reports once, however often it is asked', () => {
        click('exe-media-panel__close');
        panel.close();

        expect(section().removed).toBe(true);
        expect(mount.attrs[PANEL_OPEN_ATTR]).toBeUndefined();
        expect(mount.removed).toBe(false);
        expect(closes).toBe(1);
        expect(panel.isClosed()).toBe(true);
    });

    it('closes on Escape pressed inside it, and on no other key', () => {
        let stopped = 0;
        const press = (key: string) =>
            section().listeners.keydown.forEach(fn => fn({ key, stopPropagation: () => stopped++ }));

        press('Enter');
        expect(stopped).toBe(0);
        expect(panel.isClosed()).toBe(false);

        press('Escape');
        expect(stopped).toBe(1);
        expect(panel.isClosed()).toBe(true);
        expect(closes).toBe(1);
    });

    /** The learner was in the panel; the panel is gone; the content is where they came from. */
    it('hands focus back to the content when the learner closes it', () => {
        click('exe-media-panel__close');

        expect(content.focused).toBe(1);
    });

    /** Closed by the content, or replaced by the next video: nobody's focus is moved. */
    it('leaves focus alone when it is closed for them', () => {
        panel.close();

        expect(content.focused).toBe(0);
    });
});

describe('the Play control', () => {
    it('is hidden until a resume was refused', () => {
        expect(find('exe-media-panel__play').hidden).toBe(true);
        expect(find('exe-media-panel__status').textContent).toBe('');
    });

    it('appears with its reason, and resumes on the learner’s click', () => {
        let resumed = 0;
        panel.offerPlay(() => {
            resumed += 1;
        });

        expect(find('exe-media-panel__play').hidden).toBe(false);
        expect(find('exe-media-panel__status').attrs.role).toBe('status');
        expect(find('exe-media-panel__status').textContent).toContain('Press Play');

        click('exe-media-panel__play');

        expect(resumed).toBe(1);
        expect(find('exe-media-panel__play').hidden).toBe(true);
    });

    it('withdraws when playback started some other way', () => {
        let resumed = 0;
        panel.offerPlay(() => {
            resumed += 1;
        });
        panel.withdrawPlay();
        click('exe-media-panel__play');

        expect(find('exe-media-panel__play').hidden).toBe(true);
        expect(resumed).toBe(0);
    });

    it('is not offered on a panel that is already closed', () => {
        panel.close();
        panel.offerPlay(() => {});

        expect(find('exe-media-panel__play').hidden).toBe(true);
    });
});

/**
 * In the place the content gave it, inside the content frame's own rectangle. A real page
 * here: where things are, and what is in what, is the whole of it.
 */
describe('in the content’s own place', () => {
    const slot = { left: 100, top: 50, width: 300, height: 200 };
    let dom: JSDOM;
    let frame: HTMLIFrameElement;
    let clicks: { on: Element; listener(event?: unknown): void }[];
    let resumed: number;

    const one = <T extends Element = HTMLElement>(selector: string) => dom.window.document.querySelector<T>(selector);

    function inline(options: { slot?: typeof slot; hidden?: boolean; link?: string } = { slot }) {
        const doc = dom.window.document;
        panel = createMediaPanel({
            doc: {
                // The page's own elements, with the listener of each button kept: a click a
                // test can make is never the learner's, and the difference is the point.
                createElement: (tag: string) => {
                    const element = doc.createElement(tag);
                    const listen = element.addEventListener.bind(element);
                    element.addEventListener = (type: string, listener: (event?: unknown) => void) => {
                        if (type === 'click') clicks.push({ on: element, listener });
                        listen(type, listener as EventListener);
                    };
                    return element;
                },
                body: doc.body,
            } as never,
            inlineFrame: frame,
            translate: key => `t(${key})`,
            onClose: () => {},
            ...options,
        });
    }

    beforeEach(() => {
        dom = new JSDOM('<body><div id="wrapper"><iframe></iframe></div></body>');
        Object.assign(dom.window, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
        frame = one<HTMLIFrameElement>('iframe')!;
        Object.defineProperties(frame, { clientWidth: { value: 520 }, clientHeight: { value: 300 } });
        clicks = [];
        resumed = 0;
    });

    afterEach(() => dom.window.close());

    it('is there for a slot, and says so', () => {
        inline();

        expect(panel.inline).toBe(true);
        expect(one('.exe-media-clip > .exe-media-inline > .exe-media-panel')).not.toBeNull();
        expect(one('.exe-media-inline')?.style).toMatchObject({ left: '100px', top: '50px', opacity: '' });
        expect(one('.exe-media-float')).toBeNull();
    });

    /** A game that loads its video before showing where it goes has no slot to give yet. */
    it('is there, unseen, for a player that is opened hidden', () => {
        inline({ hidden: true });

        expect(panel.inline).toBe(true);
        expect(one('.exe-media-inline')?.style.opacity).toBe('0');

        panel.place?.({ slot });
        expect(one('.exe-media-inline')?.style).toMatchObject({ left: '100px', opacity: '' });
    });

    it('is not, with neither, or in a page where the frame has nothing to hold it', () => {
        inline({});
        expect(panel.inline).toBe(false);
        expect(one('#wrapper > .exe-media-float')).not.toBeNull();
        panel.close();

        frame.remove();
        inline();
        expect(panel.inline).toBe(false);
        expect(one('.exe-media-clip')).toBeNull();
    });

    /** While it works there is nothing of the host's to see. What is shown on an error is in reach whatever is not. */
    it('shows no bar until something goes wrong, and then one that takes the pointer', () => {
        inline({ slot, link: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ' });
        expect(one('.exe-media-panel__bar')).toBeNull();

        panel.place?.({ slot, through: true });
        panel.showFallback(true);

        expect(one('.exe-media-inline')?.style.pointerEvents).toBe('none');
        expect(one('.exe-media-inline .exe-media-panel__bar')?.style.pointerEvents).toBe('auto');
    });

    describe('the Play control', () => {
        const control = () => one<HTMLButtonElement>('.exe-media-panel__play')!;
        const press = (event: unknown) => {
            for (const click of clicks) if (click.on === control()) click.listener(event);
        };

        beforeEach(() => {
            inline();
            panel.offerPlay(() => {
                resumed += 1;
            });
        });

        /** Most hosts pass no words of their own: a picture needs none, and a screen reader gets the name. */
        it('is a picture with a name, beside the player and not in it', () => {
            expect(control().getAttribute('aria-label')).toBe('t(Play video)');
            expect(control().textContent).not.toContain('Play');
            expect(control().hidden).toBe(false);
            expect(control().closest('.exe-media-clip')).not.toBeNull();
            expect(control().closest('.exe-media-inline')).toBeNull();
            expect(control().parentElement?.style).toMatchObject({ display: '', left: '226px', top: '126px' });
        });

        it('is where no see-through layer of the content’s keeps the learner off it', () => {
            panel.place?.({ slot, through: true });

            expect(control().closest('[inert]')).toBeNull();
            expect(control().parentElement?.style.pointerEvents).toBe('auto');
        });

        /** It is a control of this page that the content chose the place of. Only the learner's hand counts. */
        it('plays on the learner’s own click, and on nothing a script made', () => {
            control().click();
            press({ isTrusted: false });
            press(undefined);
            expect(resumed).toBe(0);
            expect(control().hidden).toBe(false);

            press({ isTrusted: true });

            expect(resumed).toBe(1);
            expect(control().hidden).toBe(true);
            expect(control().parentElement?.style.display).toBe('none');
        });

        it('does that one thing: no focus is moved and nothing is opened', () => {
            const active = dom.window.document.activeElement;

            press({ isTrusted: true });

            expect(dom.window.document.activeElement).toBe(active);
            expect(one('.exe-media-panel__bar')).toBeNull();
        });

        it('goes when playback started some other way, and with the panel', () => {
            panel.withdrawPlay();
            expect(control().parentElement?.style.display).toBe('none');
            press({ isTrusted: true });
            expect(resumed).toBe(0);

            panel.offerPlay(() => {});
            panel.close();
            expect(one('.exe-media-panel__play')).toBeNull();
        });
    });
});
