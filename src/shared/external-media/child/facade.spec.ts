import { beforeEach, describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import type { OpenOptions } from '../media/controller';
import { createFacades, FACADE_ATTR, FACADE_TEXT, LEGACY_VIDEO_NOTE, type FacadeWindow } from './facade';

/**
 * What an external embed becomes in a sandboxed document: a box of the same size with a
 * link that works on its own, and a button that asks the host. Run against a real DOM,
 * because what matters here is the markup a learner is left with.
 */
const BASE = 'https://lms.example/content.php/token/7/index.html';

type Listener = (payload: unknown) => void;

interface FakeMedia {
    inline: boolean;
    on(event: string, listener: Listener): FakeMedia;
    emit(event: string, payload?: unknown): void;
}

function fakeMedia(): FakeMedia {
    const listeners: Record<string, Listener[]> = {};
    const media: FakeMedia = {
        inline: true,
        on(event, listener) {
            listeners[event] = [...(listeners[event] ?? []), listener];
            return media;
        },
        emit: (event, payload) => (listeners[event] ?? []).forEach(listener => listener(payload)),
    };
    return media;
}

let dom: JSDOM;
let requests: OpenOptions[];
/** What the host answers the next request with: a controller, or null for "nobody there". */
let answer: FakeMedia | null;

const body = () => dom.window.document.body;
const facade = () => body().querySelector(`[${FACADE_ATTR}]`) as HTMLElement;
const button = () => facade().querySelector('button') as HTMLButtonElement | null;
const link = () => facade().querySelector('a') as HTMLAnchorElement;
const status = () => facade().querySelector('[role="status"]') as HTMLElement;
const state = () => facade().getAttribute(FACADE_ATTR);
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function page(
    html: string,
    options: { host?: boolean; i18n?: Record<string, string>; legacyDriven?: boolean } = {},
): Element[] {
    dom = new JSDOM(`<body>${html}</body>`, { url: BASE });
    const win = dom.window as unknown as FacadeWindow;
    win.$exe_i18n = options.i18n;
    return createFacades({
        win,
        legacyDriven: options.legacyDriven,
        openMedia:
            options.host === false
                ? undefined
                : request => {
                      requests.push(request);
                      return Promise.resolve(answer as never);
                  },
    }).scan(body());
}

beforeEach(() => {
    requests = [];
    answer = fakeMedia();
});

describe('which embeds are replaced', () => {
    it('replaces a provider’s player, another site’s page and a document, and nothing else', () => {
        const created = page(`
            <iframe id="yt" src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>
            <iframe id="map" src="https://maps.example/embed?x=1"></iframe>
            <iframe id="pdf" src="files/handout.pdf"></iframe>
            <iframe id="own" src="page2.html"></iframe>
            <iframe id="doc" srcdoc="<p>hi</p>"></iframe>
            <iframe id="insecure" src="http://old.example/player"></iframe>
            <video src="https://cdn.example/clip.mp4"></video>`);

        expect(created).toHaveLength(3);
        expect([...body().querySelectorAll('iframe')].map(frame => frame.id)).toEqual(['own', 'doc', 'insecure']);
        // A stream the browser can play by itself is left exactly as authored.
        expect(body().querySelector('video')).not.toBeNull();
    });

    it('replaces each embed once, however often it scans', () => {
        page('<iframe src="https://player.vimeo.com/video/76979871"></iframe>');
        const again = createFacades({ win: dom.window as unknown as FacadeWindow }).scan(body());

        expect(again).toHaveLength(0);
        expect(body().querySelectorAll(`[${FACADE_ATTR}]`)).toHaveLength(1);
    });

    /**
     * A host that prepares the document itself can take a provider's address out of `src`
     * before the browser ever parses it (`host/defer-frames`), so not even the first request
     * for the frame is made. What is left is read exactly as `src` would have been.
     */
    it('replaces a frame whose address the host set aside before the browser saw it', async () => {
        const created = page(
            '<iframe width="560" height="315" data-exe-embed-src="https://www.youtube.com/embed/aqz-KE-bpKQ?start=42"></iframe>',
        );

        expect(created).toHaveLength(1);
        expect(body().querySelector('iframe')).toBeNull();
        expect(facade().style.width).toBe('560px');

        button()?.click();
        await settle();
        expect(requests).toEqual([
            { provider: 'youtube', videoId: 'aqz-KE-bpKQ', passive: true, autoplay: true, start: 42 },
        ]);
    });

    it('requests nothing from anyone until the learner asks', () => {
        page('<iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>');

        expect(requests).toEqual([]);
        expect(body().querySelector('iframe, img, script')).toBeNull();
    });
});

describe('the box it leaves', () => {
    it('is the size the author gave the iframe, and carries its classes', () => {
        page('<iframe class="video-16-9" width="560" height="315" src="https://vimeo.com/76979871"></iframe>');

        expect(facade().className).toBe('video-16-9');
        expect(facade().style.width).toBe('560px');
        expect(facade().style.height).toBe('315px');
        expect(facade().style.maxWidth).toBe('100%');
    });

    it('keeps a relative size as written', () => {
        page('<iframe width="100%" height="20em" src="https://vimeo.com/76979871"></iframe>');

        expect(facade().style.width).toBe('100%');
        expect(facade().style.height).toBe('20em');
    });

    /** The usual responsive snippet: a padded wrapper with the iframe laid over it. */
    it('lies over its container when the iframe did', () => {
        page(`<div style="position:relative;padding-bottom:56.25%;height:0">
                <iframe style="position:absolute;top:0;left:0;width:100%;height:100%"
                        src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe></div>`);

        expect(facade().style.position).toBe('absolute');
        expect(facade().style.height).toBe('100%');
    });
});

describe('a video from a provider the registry knows', () => {
    beforeEach(() => {
        page(
            '<iframe title="The water cycle" src="https://www.youtube.com/embed/aqz-KE-bpKQ?start=42&rel=0"></iframe>',
        );
    });

    it('follows nested scroll and resize until close or refusal, without repeating a position', async () => {
        let update = () => {};
        let stopped = 0;
        Object.assign(dom.window, {
            ResizeObserver: class {
                constructor(callback: () => void) {
                    update = callback;
                }
                observe() {}
                disconnect() {
                    stopped++;
                }
            },
        });
        const moves: unknown[] = [];
        let closed = false;
        Object.assign(answer!, {
            place: (slot: unknown) => moves.push(slot),
            close: () => {
                closed = true;
            },
        });
        const rect = { left: 20, top: 80, width: 400, height: 236 };
        facade().getBoundingClientRect = () => ({ ...rect }) as DOMRect;
        button()?.click();
        await settle();
        expect(requests[0]).toMatchObject({ slot: rect });
        expect(facade().style.minHeight).toBe('200px');
        update();
        expect(moves).toHaveLength(0);
        rect.top = -5;
        body().dispatchEvent(new dom.window.Event('scroll'));
        rect.width = 340;
        update();
        expect(moves).toEqual([{ ...rect, width: 400 }, rect]);
        rect.width = 0;
        update();
        expect(closed).toBe(true);
        answer?.emit('closed');
        rect.width = 350;
        dom.window.dispatchEvent(new dom.window.Event('resize'));
        expect(moves).toHaveLength(2);
        expect(stopped).toBe(1);
        answer = fakeMedia();
        button()?.click();
        await settle();
        answer.emit('error', { fatal: true });
        expect(stopped).toBe(2);
        // A panel needs no geometry updates or resize observer.
        answer = fakeMedia();
        answer.inline = false;
        button()?.click();
        await settle();
        answer.emit('closed');
        expect(stopped).toBe(2);
    });

    it('offers a Play button that says which video it plays', () => {
        expect(button()?.textContent).toBe('Play');
        expect(button()?.getAttribute('aria-label')).toBe('Play: The water cycle');
        expect(button()?.getAttribute('type')).toBe('button');
    });

    /**
     * A tab opened from a sandbox is sandboxed too, and a provider's page does not load in
     * one. The host offers that link beside the player; here it is only said whose video
     * this is, before anything is asked of them.
     */
    it('leaves the link to the provider’s page to the host, and says where the video comes from', () => {
        expect(facade().querySelector('a')).toBeNull();
        expect(facade().textContent).toContain('www.youtube.com');
    });

    /** By provider and id: nothing else the author wrote in the address crosses to the host. */
    it('asks the host by provider and id, to show and not to be driven, from where the author said', async () => {
        button()?.click();
        await settle();

        expect(requests).toEqual([
            { provider: 'youtube', videoId: 'aqz-KE-bpKQ', passive: true, autoplay: true, start: 42 },
        ]);
    });

    it('cannot be pressed twice while the host is opening it, or while it is open', async () => {
        button()?.click();
        expect(state()).toBe('opening');
        expect(button()?.disabled).toBe(true);

        await settle();
        answer?.emit('ready');

        expect(state()).toBe('open');
        expect(button()?.disabled).toBe(true);
    });

    it('can be played again once the player was closed', async () => {
        button()?.click();
        await settle();
        answer?.emit('ready');
        answer?.emit('closed');

        expect(state()).toBe('idle');
        expect(button()?.disabled).toBe(false);
    });
});

describe('when the video cannot be shown', () => {
    beforeEach(() => page('<iframe src="https://www.dailymotion.com/embed/video/x8abc12"></iframe>'));

    /** A package opened where nothing hosts it: the answer is nobody, and it comes. */
    it('says so and leaves the link when there is no host', async () => {
        answer = null;
        button()?.click();
        await settle();

        expect(state()).toBe('unavailable');
        expect(button()).toBeNull();
        expect(status().textContent).toBe(FACADE_TEXT.cannotShowHere);
        // Nobody else will offer it, so the link is here after all, such as it is.
        expect(link().href).toBe('https://www.dailymotion.com/video/x8abc12');
        expect(link().textContent).toBe('View content from www.dailymotion.com');
        expect(link().target).toBe('_blank');
        expect(link().rel).toBe('noopener noreferrer');
    });

    /** A host that refuses says so itself, with a link of its own that opens a tab that works. */
    it('says so and leaves the link to the host when the host refuses it', async () => {
        button()?.click();
        await settle();
        answer?.emit('error', { code: 'blocked', fatal: true });

        expect(state()).toBe('unavailable');
        expect(button()).toBeNull();
        expect(status().textContent).toBe(FACADE_TEXT.cannotShowHere);
        expect(facade().querySelector('a')).toBeNull();
    });

    /** The provider's own refusal: the player stays, showing why, and the link is the way out. */
    it('points at the link when the player reports it cannot play, and keeps the player', async () => {
        button()?.click();
        await settle();
        answer?.emit('ready');
        answer?.emit('error', { code: '150', fatal: false });

        expect(state()).toBe('open');
        expect(status().textContent).toBe(FACADE_TEXT.cannotShowHere);
    });

    /** The host shows a Play button of its own beside the video; nothing is wrong here. */
    it('says nothing when the browser only wants a click on the player', async () => {
        button()?.click();
        await settle();
        answer?.emit('ready');
        answer?.emit('error', { code: 'play_blocked', fatal: false });

        expect(status().textContent).toBe('');
        expect(state()).toBe('open');
    });
});

describe('a page from a site the registry has no name for', () => {
    beforeEach(() => page('<iframe src="https://maps.example/embed?x=1"></iframe>'));

    it('offers to show it, named by where it comes from, and links to it', () => {
        expect(button()?.textContent).toBe('View content from maps.example');
        expect(link().href).toBe('https://maps.example/embed?x=1');
        expect(link().textContent).toBe('New window');
    });

    it('asks the host by address, which is the host’s to accept or refuse', async () => {
        button()?.click();
        await settle();

        expect(requests).toEqual([{ url: 'https://maps.example/embed?x=1' }]);
    });
});

describe('a document', () => {
    it('is a link by its file name and nothing else, when it belongs to the package', () => {
        page('<iframe src="files/Unit%201%20handout.pdf"></iframe>');

        expect(button()).toBeNull();
        expect(link().href).toBe('https://lms.example/content.php/token/7/files/Unit%201%20handout.pdf');
        expect(link().textContent).toBe('Unit 1 handout.pdf');
    });

    it('keeps the name as written, and goes on with the page, when an escape in it is not valid', () => {
        page('<iframe src="files/100%.pdf"></iframe><iframe id="map" src="https://maps.example/embed"></iframe>');

        expect(body().querySelectorAll('iframe')).toHaveLength(0);
        expect(link().textContent).toBe('100%.pdf');
    });

    it('is a link named by its site when it lives somewhere else', () => {
        page('<iframe src="https://files.example.org/handout.pdf"></iframe>');

        expect(button()).toBeNull();
        expect(link().textContent).toBe('View content from files.example.org');
    });
});

describe('with nobody to ask', () => {
    it('is its link, with no button to press in vain', () => {
        page('<iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>', { host: false });

        expect(button()).toBeNull();
        expect(link().href).toBe('https://www.youtube.com/watch?v=aqz-KE-bpKQ');
    });
});

describe('in the content’s language', () => {
    it('uses the export’s own strings where it has them, and English where it does not', async () => {
        answer = null;
        page('<iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>', {
            i18n: { play: 'Reproducir', viewContentFrom: 'Ver contenido de %s', cannotShowHere: '' },
        });

        expect(button()?.textContent).toBe('Reproducir');

        button()?.click();
        await settle();
        expect(link().textContent).toBe('Ver contenido de www.youtube.com');
        expect(status().textContent).toBe(FACADE_TEXT.cannotShowHere);
    });
});

describe('an interactive video from an export that predates this script', () => {
    // What the released iDevice leaves on the page: the address of its video in a hidden
    // paragraph, and a cover with a link that starts the attempt and reveals a player its
    // script fills only once the provider's own has loaded, which a sandbox does not allow.
    const legacy = (href: string) => `
        <div class="exe-interactive-video">
            <p id="exe-interactive-video-file" class="js-hidden"><a href="${href}">video</a></p>
            <div id="activity">
                <div id="activity-cover"><h2>A film</h2><p id="start-activity"><a href="#" id="start-link">Start</a></p></div>
                <div id="player"></div>
            </div>
        </div>`;

    it('offers the video where the start link was, and says its questions are not shown', async () => {
        const created = page(legacy('https://www.youtube.com/watch?v=aqz-KE-bpKQ'));

        expect(created).toHaveLength(1);
        expect(facade().parentElement?.id).toBe('activity-cover');
        // Nothing is left to start: starting reports an attempt that could not be finished.
        expect(body().querySelector('#start-link')).toBeNull();
        expect(facade().textContent).toContain(LEGACY_VIDEO_NOTE);

        button()?.click();
        await settle();
        expect(requests).toEqual([{ provider: 'youtube', videoId: 'aqz-KE-bpKQ', passive: true, autoplay: true }]);
        // Asking does not take the explanation away.
        expect(facade().textContent).toContain(LEGACY_VIDEO_NOTE);
    });

    it('does it once, and again if the page puts the start link back', () => {
        page(legacy('https://mediateca.educa.madrid.org/video/ywxnnec399bb1seu'));
        const facades = createFacades({ win: dom.window as unknown as FacadeWindow });

        expect(facades.scan(body())).toHaveLength(0);
        facade().outerHTML = '<p id="start-activity"><a href="#" id="start-link">Start</a></p>';
        expect(facades.scan(body())).toHaveLength(1);
        expect(body().querySelector('#start-link')).toBeNull();
    });

    /** `child/legacy-youtube` gave that script the player it asks for, so its own start link works. */
    it('leaves it alone once its script has been given a player', () => {
        expect(page(legacy('https://www.youtube.com/watch?v=aqz-KE-bpKQ'), { legacyDriven: true })).toHaveLength(0);
        expect(body().querySelector('#start-link')).not.toBeNull();
    });

    it('is the link and the explanation where there is nobody to ask', () => {
        expect(page(legacy('https://www.youtube.com/watch?v=aqz-KE-bpKQ'), { host: false })).toHaveLength(1);
        expect(body().querySelector('#start-link')).toBeNull();
        expect(link().getAttribute('href')).toBe('https://www.youtube.com/watch?v=aqz-KE-bpKQ');
        expect(facade().textContent).toContain(LEGACY_VIDEO_NOTE);
    });

    it('leaves a video of the package itself to its own player', () => {
        expect(page(legacy('resources/clip.mp4'))).toHaveLength(0);
        expect(body().querySelector('#start-link')).not.toBeNull();
    });
});
