import { beforeEach, describe, expect, it } from 'bun:test';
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
