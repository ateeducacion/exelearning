import { beforeEach, describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import type { OpenMediaRequest } from '../media/media-child';
import { createFacades, FACADE_ATTR, FACADE_TEXT, type Facades, type FacadeWindow, LEGACY_VIDEO_NOTE } from './facade';

/**
 * What an external embed becomes in a sandboxed document: a box of the same size with a
 * link that works on its own, and a button that asks the host. Run against a real DOM,
 * because what matters here is the markup a learner is left with.
 */
const BASE = 'https://lms.example/content.php/token/7/index.html';
const VIMEO = 'https://vimeo.com/76979871';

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
let facades: Facades;
let requests: OpenMediaRequest[];
/** What the host answers the next request with: a controller, or null for "nobody there". */
let answer: FakeMedia | null;

const body = () => dom.window.document.body;
const facade = () => body().querySelector(`[${FACADE_ATTR}]`) as HTMLElement;
const button = () => facade().querySelector('button') as HTMLButtonElement | null;
const link = () => facade().querySelector('a') as HTMLAnchorElement;
const status = () => facade().querySelector('[role="status"]') as HTMLElement;
const state = () => facade().getAttribute(FACADE_ATTR);
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
/** What was asked for, without the box it was asked for. */
const asked = () => requests.map(({ element: _element, ...request }) => request);

function page(
    html: string,
    options: {
        host?: boolean;
        i18n?: Record<string, string>;
        legacyDriven?: boolean;
        /** How big the browser laid every frame out. A DOM library lays nothing out. */
        laidOut?: { width: number; height: number };
    } = {},
): Element[] {
    dom = new JSDOM(`<body>${html}</body>`, { url: BASE });
    const win = dom.window as unknown as FacadeWindow;
    win.$exe_i18n = options.i18n;
    const { laidOut } = options;
    if (laidOut) {
        const frame = dom.window.HTMLIFrameElement.prototype;
        frame.getBoundingClientRect = () => laidOut as DOMRect;
        Object.defineProperty(frame, 'clientHeight', { get: () => laidOut.height });
    }
    facades = createFacades({
        win,
        legacyDriven: options.legacyDriven,
        openMedia:
            options.host === false
                ? undefined
                : request => {
                      requests.push(request);
                      return Promise.resolve(answer as never);
                  },
    });
    return facades.scan(body());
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
        expect(asked()).toEqual([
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

    /**
     * A browser reads the number such an attribute starts with, as pixels or as a share, and
     * nothing after it. A lightbox writes "500/embed/?moog_width=500" for a Vimeo frame.
     */
    it('reads a size as a browser reads the attribute: the number it starts with, or a share', () => {
        page('<iframe width="100%" height="20em" src="https://vimeo.com/76979871"></iframe>');
        expect(facade().style.width).toBe('100%');
        expect(facade().style.height).toBe('20px');

        page('<iframe width="500/embed/?moog_width=500" height=" 281.5" src="https://vimeo.com/76979871"></iframe>');
        expect(facade().style.width).toBe('500px');
        expect(facade().style.height).toBe('281.5px');
    });

    /** A frame is a part of its line of text: centred with it, beside the one before it. */
    it('takes the frame’s place in the line, as a frame does', () => {
        page(`<p style="text-align:center"><iframe width="320" height="180" src="${VIMEO}"></iframe></p>`);

        expect(facade().style.display).toBe('inline-block');
        // What puts it on the line by its bottom edge, as a frame is, and not by its text.
        expect(facade().style.overflow).toBe('hidden');
    });

    it('keeps the float, the margins and the display the author gave the frame', () => {
        page(
            `<iframe style="float:right;margin:0 0 1em 1em" width="320" height="180" src="${VIMEO}"></iframe>` +
                `<iframe style="display:block;margin:0 auto" width="320" height="180" src="${VIMEO}"></iframe>`,
        );
        const [floated, block] = Array.from(body().querySelectorAll<HTMLElement>(`[${FACADE_ATTR}]`));

        expect(floated.style.cssFloat).toBe('right');
        expect(floated.style.marginLeft).toBe('1em');
        expect(block.style.display).toBe('block');
        expect(block.style.marginLeft).toBe('auto');
        expect(block.style.width).toBe('320px');
    });

    /** It goes on fitting its container when that changes, where a measured size would not. */
    it('keeps a size and a shape written in the frame’s style', () => {
        page('<iframe style="width:100%;aspect-ratio:16/9" src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>', {
            laidOut: { width: 578, height: 325 },
        });

        expect(facade().style.width).toBe('100%');
        expect(facade().style.aspectRatio).toBe('16 / 9');
        expect(facade().style.height).toBe('');
        expect(facade().style.minHeight).toBe('');
    });

    it('keeps the widest the author let the frame be, and is no wider than its container without one', () => {
        page(
            '<iframe style="width:100%;max-width:560px;aspect-ratio:16/9" src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>' +
                '<iframe style="width:100%;aspect-ratio:16/9" src="https://www.youtube.com/embed/M7lc1UVf-VE"></iframe>',
        );

        const [capped, free] = Array.from(body().querySelectorAll<HTMLElement>(`[${FACADE_ATTR}]`));
        expect(capped.style.maxWidth).toBe('560px');
        expect(free.style.maxWidth).toBe('100%');
    });

    /**
     * A frame brings a width of its own to a container that takes its width from what is in
     * it, which is where a share of that width leads. A box would bring the width of its words.
     */
    it('is as wide as a frame where its width is a share of a width its container takes from it', () => {
        page('<iframe style="width:100%;aspect-ratio:16/9" src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>');

        const inside = facade().firstElementChild as HTMLElement;
        expect(inside.style.width).toBe('300px');
        // And as wide as the box, whatever that comes to be.
        expect(inside.style.minWidth).toBe('100%');
        expect(inside.style.maxWidth).toBe('100%');
    });

    it('is the size the page gave a frame that says none itself', () => {
        page('<iframe src="https://vimeo.com/76979871"></iframe>', { laidOut: { width: 480, height: 270 } });

        expect(facade().style.width).toBe('480px');
        expect(facade().style.height).toBe('270px');
    });

    /** Inside a block that starts closed nothing has a size yet, and a box of no size stays one. */
    it('is the size of a frame with none, where the frame could not be measured', () => {
        page('<iframe src="https://vimeo.com/76979871"></iframe>');

        expect(facade().style.width).toBe('300px');
        expect(facade().style.height).toBe('150px');
    });

    /** A browser gives such a frame the height of a frame with none; a box would get nothing. */
    it('is as high as the frame was, when its height is a share of a height its container does not have', () => {
        page('<iframe width="50%" height="50%" src="https://vimeo.com/76979871"></iframe>', {
            laidOut: { width: 289, height: 150 },
        });
        expect(facade().style.width).toBe('50%');
        expect(facade().style.height).toBe('150px');

        page('<iframe width="50%" height="50%" src="https://vimeo.com/76979871"></iframe>', {
            laidOut: { width: 289, height: 200 },
        });
        expect(facade().style.height).toBe('50%');
    });

    /** YouTube shows nothing in less. An author who gave a size gave the video's shape with it. */
    it('is no lower than YouTube’s smallest player, unless the author said how big', () => {
        const youtube = 'src="https://www.youtube.com/embed/aqz-KE-bpKQ"';
        const floor = (frame: string) => {
            page(frame);
            return facade().style.minHeight;
        };

        expect(floor(`<iframe ${youtube}></iframe>`)).toBe('200px');
        expect(floor(`<iframe width="300" height="169" ${youtube}></iframe>`)).toBe('');
        expect(floor(`<iframe style="width:100%;aspect-ratio:16/9" ${youtube}></iframe>`)).toBe('');
        expect(floor('<iframe src="https://vimeo.com/76979871"></iframe>')).toBe('');
    });

    /** A theme that colours every paragraph would leave them dark on the black of the box. */
    it('says each of its lines in white, whatever the page says of paragraphs', async () => {
        answer = null;
        page('<iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>');
        button()?.click();
        await settle();
        const lines = Array.from(facade().querySelectorAll<HTMLElement>('*')).filter(
            line => line.tagName !== 'BUTTON' && line.textContent && !line.firstElementChild,
        );

        expect(lines.length).toBeGreaterThan(1);
        expect(lines.map(line => line.style.color)).toEqual(lines.map(() => 'rgb(255, 255, 255)'));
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

    /** Where the box is, and what is over it, is for whoever talks to the host to follow. */
    it('hands over the box, for the player to be put where it is', async () => {
        button()?.click();
        await settle();

        expect(requests[0].element).toBe(facade());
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

        expect(asked()).toEqual([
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

/**
 * Some of what a page does to its content it does by writing it again from its markup: a
 * block that folds, a set of tabs. What comes back is a copy of the box that nobody built,
 * with whatever the original said at that moment.
 */
describe('a box the page wrote again from its markup', () => {
    const rewrite = () => {
        const block = body().querySelector('#block') as HTMLElement;
        block.innerHTML = String(block.innerHTML);
        return facades.scan(body());
    };

    beforeEach(() => {
        page(`<div id="block"><iframe width="480" height="270" src="${VIMEO}"></iframe></div>`);
    });

    it('plays as the one it is a copy of did', async () => {
        const original = facade();
        expect(rewrite()).toEqual([]);
        expect(facade()).not.toBe(original);

        button()?.click();
        await settle();
        expect(asked()).toEqual([{ provider: 'vimeo', videoId: '76979871', passive: true, autoplay: true }]);
        expect(requests[0].element).toBe(facade());
        expect(state()).toBe('opening');
    });

    /** The player went with the box it was in. The copy only says one is open. */
    it('can be pressed, though it is a copy of one whose video was open', async () => {
        button()?.click();
        await settle();
        answer?.emit('ready');
        expect(button()?.disabled).toBe(true);
        rewrite();

        expect(state()).toBe('idle');
        expect(button()?.disabled).toBe(false);
        button()?.click();
        await settle();
        expect(requests).toHaveLength(2);
    });

    it('stays as it is when it is a copy of one that could not be shown', async () => {
        answer = null;
        button()?.click();
        await settle();
        rewrite();

        expect(state()).toBe('unavailable');
        expect(status().textContent).toBe(FACADE_TEXT.cannotShowHere);
        expect(link().href).toBe('https://vimeo.com/76979871');
    });

    /**
     * Markup that is read again must say the same thing twice: a block inside a paragraph
     * ends the paragraph when it is, and the box would fall out of the place it was given.
     */
    it('is where the one it copies was, in a paragraph as anywhere', () => {
        page(`<div id="block"><p style="text-align:center">See: <iframe src="${VIMEO}"></iframe></p></div>`);
        rewrite();

        expect(facade().parentElement?.tagName).toBe('P');
        expect(body().querySelectorAll('p')).toHaveLength(1);
        expect(button()?.textContent).toBe('Play');
        expect(status()).not.toBeNull();
    });

    it('is not taken for a copy while it is the one that was built', async () => {
        button()?.click();
        await settle();
        answer?.emit('ready');
        facades.scan(body());

        expect(state()).toBe('open');
        expect(button()?.disabled).toBe(true);
    });
});

/**
 * A lightbox, a hotspot of a panorama: the learner pressed something, and the page answers
 * with a provider's frame. The press was the asking, and a second one for the same video
 * would be one too many.
 */
describe('a frame the page adds while the learner’s press is still being answered', () => {
    const pressed = (active: boolean) =>
        Object.defineProperty(dom.window.navigator, 'userActivation', {
            value: { isActive: active },
            configurable: true,
        });
    const add = (src: string, live = true) => {
        body().insertAdjacentHTML('beforeend', `<div id="pp_full_res"><iframe src="${src}"></iframe></div>`);
        return facades.scan(body(), live);
    };

    /** How big the browser has laid the box out: nothing, until the page shows it. */
    let shown: { width: number; height: number };
    let frames: (() => void)[];

    beforeEach(() => {
        page('<p>A page.</p>');
        shown = { width: 500, height: 344 };
        frames = [];
        dom.window.HTMLSpanElement.prototype.getBoundingClientRect = () => shown as DOMRect;
        dom.window.requestAnimationFrame = callback => frames.push(callback as () => void);
    });

    it('is opened at once, playing if its address says so', async () => {
        pressed(true);
        add('https://www.youtube.com/embed/aqz-KE-bpKQ?rel=1&autoplay=1');
        await settle();

        expect(asked()).toEqual([{ provider: 'youtube', videoId: 'aqz-KE-bpKQ', passive: true, autoplay: true }]);
        expect(requests[0].element).toBe(facade());
        expect(button()?.disabled).toBe(true);
    });

    it('is opened at once and left for the learner to start, if its address does not', async () => {
        pressed(true);
        add('https://mediateca.educa.madrid.org/video/ywxnnec399bb1seu/fs');
        await settle();

        expect(asked()).toMatchObject([{ provider: 'mediateca-madrid', passive: true, autoplay: false }]);
    });

    /**
     * A lightbox puts the frame in while it is still out of sight, and fades in after. Asked
     * for then, the video has no place in the page and is shown beside it.
     */
    it('is opened when the page shows it, if that is not at once', async () => {
        shown = { width: 0, height: 0 };
        pressed(true);
        add('https://www.youtube.com/embed/aqz-KE-bpKQ?autoplay=1');
        frames.splice(0).forEach(frame => frame());
        await settle();
        expect(requests).toEqual([]);

        shown = { width: 500, height: 344 };
        frames.splice(0).forEach(frame => frame());
        await settle();
        expect(asked()).toEqual([{ provider: 'youtube', videoId: 'aqz-KE-bpKQ', passive: true, autoplay: true }]);
        expect(frames).toEqual([]);
    });

    it('is left to its own button if the page has not shown it by the time the press is over', async () => {
        shown = { width: 0, height: 0 };
        pressed(true);
        add('https://www.youtube.com/embed/aqz-KE-bpKQ?autoplay=1');
        pressed(false);
        frames.splice(0).forEach(frame => frame());
        shown = { width: 500, height: 344 };
        await settle();

        expect(frames).toEqual([]);
        expect(requests).toEqual([]);
        expect(button()?.disabled).toBe(false);
    });

    it('waits for its own button when nothing was pressed, or the browser cannot say', async () => {
        add('https://www.youtube.com/embed/aqz-KE-bpKQ?autoplay=1');
        pressed(false);
        add('https://www.youtube.com/embed/aqz-KE-bpKQ?autoplay=1');
        await settle();

        expect(requests).toEqual([]);
        expect(body().querySelectorAll('button')).toHaveLength(2);
    });

    it('waits for its own button when it was in the page all along', async () => {
        pressed(true);
        add('https://www.youtube.com/embed/aqz-KE-bpKQ?autoplay=1', false);
        await settle();

        expect(requests).toEqual([]);
    });

    /** By its address, which the host may well refuse: that is asked for, not assumed. */
    it('waits for its own button when it is a page the registry has no name for', async () => {
        pressed(true);
        add('https://maps.example/embed?x=1');
        await settle();

        expect(requests).toEqual([]);
    });
});

/** Dailymotion plays some videos only in the player their publisher set up for them. */
describe('a video whose address names a player', () => {
    it('is asked for with the player, and with the address for a host that knows of no players', async () => {
        const address = 'https://geo.dailymotion.com/player/xtv3w.html?video=xc7eaxq';
        page(`<iframe src="${address}"></iframe>`);
        button()?.click();
        await settle();

        expect(asked()).toEqual([
            { provider: 'dailymotion', videoId: 'xc7eaxq', passive: true, autoplay: true, player: 'xtv3w', address },
        ]);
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
        // Beside the content: the box is a few lines in the activity's cover, not a place for a video.
        expect(requests).toEqual([{ provider: 'youtube', videoId: 'aqz-KE-bpKQ', passive: true, autoplay: true }]);
        // Asking does not take the explanation away.
        expect(facade().textContent).toContain(LEGACY_VIDEO_NOTE);
    });

    /** That script plays a Mediateca video in a player of its own, which works here as anywhere. */
    it('leaves the start link of a video the script plays itself', () => {
        expect(page(legacy('https://mediateca.educa.madrid.org/video/ywxnnec399bb1seu'))).toHaveLength(0);
        expect(body().querySelector('#start-link')).not.toBeNull();
    });

    it('does it once, and again if the page puts the start link back', () => {
        page(legacy('https://vimeo.com/76979871'));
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
