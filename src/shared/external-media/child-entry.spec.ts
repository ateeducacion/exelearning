import { beforeEach, describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import { FACADE_ATTR } from './child/facade';
import { bootWhenReady, publishChild, startChild, type ChildWindow } from './child-entry';
import type { MediaBridge } from './media/media-child';

/**
 * Where the child acts, and where it leaves a document exactly as authored. The second is
 * the one that matters most: a package that works today on `file://`, or framed
 * same-origin by another LMS, must not have its embeds taken away.
 */
const EMBED = '<iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>';

let dom: JSDOM;
let opened: unknown[];
let observers: { callback: () => void; target: unknown; options: unknown }[];

const media = {
    openMedia: (request: unknown) => {
        opened.push(request);
        return Promise.resolve(null);
    },
} as unknown as MediaBridge;

/** A window over a real document; `origin` and `href` say where it is running. */
function windowAt(href: string, origin: string, extra: Partial<ChildWindow> = {}): ChildWindow {
    dom = new JSDOM(`<body>${EMBED}</body>`);
    const win = {
        origin,
        location: { href },
        document: dom.window.document,
        parent: {},
        MutationObserver: class {
            constructor(private callback: () => void) {}
            observe(target: unknown, options: unknown) {
                observers.push({ callback: this.callback, target, options });
            }
        },
        ...extra,
    };
    return win as unknown as ChildWindow;
}

const sandboxed = (extra: Partial<ChildWindow> = {}) =>
    windowAt('https://lms.example/content.php/t/1/index.html', 'null', extra);
const facades = () => dom.window.document.querySelectorAll(`[${FACADE_ATTR}]`);
const frames = () => dom.window.document.querySelectorAll('iframe');

beforeEach(() => {
    opened = [];
    observers = [];
});

describe('a document that is not sandboxed', () => {
    it('is left exactly as authored when it has an origin of its own', () => {
        const entry = startChild(
            windowAt('https://lms.example/pluginfile.php/1/index.html', 'https://lms.example'),
            media,
        );

        expect(entry.started).toBe(false);
        expect(frames()).toHaveLength(1);
        expect(observers).toEqual([]);
    });

    /** `file://` is an opaque origin too, and there the embeds load fine. */
    it('is left exactly as authored on file://', () => {
        const entry = startChild(windowAt('file:///home/me/export/index.html', 'null'), media);

        expect(entry.started).toBe(false);
        expect(frames()).toHaveLength(1);
    });
});

describe('a sandboxed document', () => {
    it('has its external embeds replaced at once, with no host heard from', () => {
        const entry = startChild(sandboxed(), media);

        expect(entry.started).toBe(true);
        expect(frames()).toHaveLength(0);
        expect(facades()).toHaveLength(1);
        expect(opened).toEqual([]);
    });

    it('keeps up with content that arrives later, watching for nodes and nothing else', () => {
        startChild(sandboxed(), media);
        expect(observers).toHaveLength(1);
        expect(observers[0].options).toEqual({ childList: true, subtree: true });

        dom.window.document.body.insertAdjacentHTML('beforeend', '<iframe src="https://vimeo.com/76979871"></iframe>');
        observers[0].callback();

        expect(frames()).toHaveLength(0);
        expect(facades()).toHaveLength(2);
    });

    /** A lightbox, a hotspot: the press that made the page add the frame was the asking. */
    it('opens a frame the page adds while a press is being answered, and none that was there before', () => {
        startChild(sandboxed({ navigator: { userActivation: { isActive: true } } } as never), media);
        expect(opened).toEqual([]);
        // The page shows what it adds: a DOM library lays nothing out.
        dom.window.HTMLSpanElement.prototype.getBoundingClientRect = () => ({ width: 300, height: 150 }) as DOMRect;

        dom.window.document.body.insertAdjacentHTML('beforeend', '<iframe src="https://vimeo.com/76979871"></iframe>');
        observers[0].callback();

        expect(opened).toEqual([expect.objectContaining({ provider: 'vimeo', videoId: '76979871', autoplay: false })]);
    });

    it('asks the host through the media bridge when the learner presses Play', () => {
        startChild(sandboxed(), media);
        (facades()[0].querySelector('button') as HTMLButtonElement).click();

        expect(opened).toEqual([expect.objectContaining({ provider: 'youtube', videoId: 'aqz-KE-bpKQ' })]);
    });

    /** Its own tab: the response is sandboxed, and there is no page around it to ask. */
    it('offers the link alone when it is not framed', () => {
        const win = sandboxed();
        (win as { parent: unknown }).parent = win;
        startChild(win, media);

        expect(facades()).toHaveLength(1);
        expect(facades()[0].querySelector('button')).toBeNull();
        expect(facades()[0].querySelector('a')).not.toBeNull();
    });

    it('still replaces embeds where there is nothing to observe with', () => {
        startChild(sandboxed({ MutationObserver: undefined }), media);

        expect(facades()).toHaveLength(1);
    });

    describe('with the interactive video of an export from before it could ask a host', () => {
        const LEGACY = `<div class="exe-interactive-video">
            <p id="exe-interactive-video-file"><a href="https://www.youtube.com/watch?v=aqz-KE-bpKQ">video</a></p>
            <div id="activity-cover"><p id="start-activity"><a href="#" id="start-link">Start</a></p></div>
            <div id="player"></div>
        </div>`;
        const legacyPage = (win: ChildWindow) => {
            dom.window.document.body.innerHTML = LEGACY;
            return win as ChildWindow & {
                YT?: { Player: new (target: string, config: object) => { playVideo(): void } };
            };
        };

        it('gives its script the player it waits for, played by the host, and leaves its start link alone', () => {
            const win = legacyPage(sandboxed());
            startChild(win, media);

            expect(dom.window.document.querySelector('#start-link')).not.toBeNull();
            expect(facades()).toHaveLength(0);
            new (win.YT as NonNullable<typeof win.YT>).Player('player', { videoId: 'aqz-KE-bpKQ' }).playVideo();
            expect(opened).toEqual([
                {
                    provider: 'youtube',
                    videoId: 'aqz-KE-bpKQ',
                    autoplay: true,
                    // Where the script expects its player: the host puts it there if it can.
                    element: dom.window.document.getElementById('player'),
                },
            ]);
        });

        /** Nobody to play it: starting would report an attempt that cannot be finished. */
        it('takes the start link away and says why where it is not framed', () => {
            const win = legacyPage(sandboxed());
            (win as { parent: unknown }).parent = win;
            startChild(win, media);

            expect(win.YT).toBeUndefined();
            expect(dom.window.document.querySelector('#start-link')).toBeNull();
            expect(facades()).toHaveLength(1);
        });
    });
});

describe('publishing', () => {
    it('publishes one name, carrying the bridge an iDevice drives a video through', () => {
        const win = sandboxed() as ChildWindow & Record<string, unknown>;
        const bridge = publishChild(win);

        expect(win.exeExternalMediaChild).toEqual({ media: bridge });
    });
});

describe('bootWhenReady', () => {
    it('waits for the document while it is still loading', () => {
        const listeners: Record<string, () => void> = {};
        let booted = 0;
        bootWhenReady(
            { readyState: 'loading', addEventListener: (type, fn) => (listeners[type] = fn) },
            () => booted++,
        );

        expect(booted).toBe(0);
        listeners.DOMContentLoaded();
        expect(booted).toBe(1);
    });

    it('runs at once in a document that already has its body', () => {
        let booted = 0;
        bootWhenReady({ readyState: 'interactive', addEventListener: () => {} }, () => booted++);

        expect(booted).toBe(1);
    });
});
