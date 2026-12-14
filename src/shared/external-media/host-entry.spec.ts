import { beforeEach, describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import { attach, publishHost, type HostWindow } from './host-entry';

/**
 * The host over a real page: one content frame named by the page, a container of the
 * page's own, and real `MessageChannel`s. What each part decides is tested where it lives;
 * this is that the page's choices — which frame, which container, which words, which
 * policy — reach them.
 */
let dom: JSDOM;
let win: HostWindow & Record<string, unknown>;
let frame: HTMLIFrameElement;
let panel: HTMLElement;
let listeners: ((event: unknown) => void)[];
/** The content's end of the port, as the welcome delivered it. */
let port: MessagePort;
let events: Record<string, unknown>[];

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function hello(source: unknown): void {
    listeners.forEach(fn => fn({ source, data: { type: 'exe-media', v: 1, action: 'hello', helloId: 'h1' } }));
}

async function command(data: Record<string, unknown>): Promise<void> {
    port.postMessage({ type: 'exe-media', v: 1, ...data });
    await tick();
}

function attachWith(options: Parameters<typeof attach>[2] = {}) {
    const contentWindow = {
        postMessage: (_message: unknown, _target: string, ports: MessagePort[]) => {
            port = ports[0];
            port.onmessage = event => events.push(event.data as Record<string, unknown>);
        },
    };
    Object.defineProperty(frame, 'contentWindow', { value: contentWindow, configurable: true });
    const handle = attach(win, frame, options);
    hello(contentWindow);
    return handle;
}

beforeEach(() => {
    dom = new JSDOM('<body><iframe id="content"></iframe><div id="media"></div></body>', {
        url: 'https://lms.example/mod/exelearning/view.php?id=3',
    });
    listeners = [];
    events = [];
    frame = dom.window.document.getElementById('content') as HTMLIFrameElement;
    panel = dom.window.document.getElementById('media') as HTMLElement;
    win = {
        document: dom.window.document,
        location: { origin: 'https://lms.example' },
        MessageChannel,
        addEventListener: (_type: string, fn: (event: unknown) => void) => listeners.push(fn),
        removeEventListener: (_type: string, fn: (event: unknown) => void) => {
            listeners = listeners.filter(listener => listener !== fn);
        },
    } as never;
});

describe('attaching to the content frame the page names', () => {
    it('shows what the content asks for in the page’s own container, sandboxed', async () => {
        attachWith({ panel });
        await command({ action: 'open', provider: 'youtube', videoId: 'aqz-KE-bpKQ' });

        const player = panel.querySelector('iframe') as HTMLIFrameElement;
        expect(player.src).toContain('https://www.youtube-nocookie.com/embed/aqz-KE-bpKQ');
        expect(player.src).toContain('origin=https%3A%2F%2Flms.example');
        expect(player.getAttribute('sandbox')).toContain('allow-same-origin');
        expect(player.getAttribute('sandbox')).not.toContain('allow-top-navigation');
        expect(player.getAttribute('referrerpolicy')).toBe('strict-origin-when-cross-origin');
        expect(panel.getAttribute('data-exe-media-open')).toBe('true');
    });

    it('floats the player on the page when it was given no container', async () => {
        attachWith();
        await command({ action: 'open', provider: 'vimeo', videoId: '76979871' });

        expect(panel.children).toHaveLength(0);
        expect(dom.window.document.querySelector('body > .exe-media-float iframe')).not.toBeNull();
        expect(dom.window.document.querySelector('dialog')).toBeNull();
    });

    it('labels the panel with the page’s words, and falls back to the English source', async () => {
        attachWith({ panel, strings: { 'Close video': 'Cerrar el vídeo' } });
        await command({ action: 'open', provider: 'vimeo', videoId: '76979871' });

        expect(panel.querySelector('.exe-media-panel__close')?.getAttribute('aria-label')).toBe('Cerrar el vídeo');
        expect(panel.querySelector('.exe-media-panel')?.getAttribute('aria-label')).toBe('Video player');
    });

    it('applies the page’s policy to what the content names', async () => {
        attachWith({ panel, policy: { strict: true } });
        await command({ action: 'open', url: 'https://maps.example/embed', playbackId: 'p1' });

        expect(panel.querySelector('iframe')).toBeNull();
        expect(events).toEqual([expect.objectContaining({ action: 'error', code: 'blocked', playbackId: 'p1' })]);
    });

    it('closes on the learner’s click, tells the content, and gives focus back to its frame', async () => {
        attachWith({ panel });
        await command({ action: 'open', provider: 'dailymotion', videoId: 'x8abcd1', passive: true });
        (panel.querySelector('.exe-media-panel__close') as HTMLElement).click();
        await tick();

        expect(panel.querySelector('iframe')).toBeNull();
        expect(events.map(event => event.action)).toEqual(['ready', 'closed']);
        expect(dom.window.document.activeElement).toBe(frame);
    });

    it('answers no frame but the one it was given', () => {
        attachWith({ panel });
        const before = events.length;
        let answered = 0;
        hello({ postMessage: () => (answered += 1) });

        expect(answered).toBe(0);
        expect(events).toHaveLength(before);
    });

    it('takes its player and its listener away when detached', async () => {
        const handle = attachWith({ panel });
        await command({ action: 'open', provider: 'youtube', videoId: 'aqz-KE-bpKQ' });

        handle.detach();

        expect(panel.querySelector('iframe')).toBeNull();
        expect(listeners).toEqual([]);
    });
});

describe('publishing', () => {
    it('publishes one name with one way in', () => {
        publishHost(win);

        expect(Object.keys(win.exeExternalMediaHost as object)).toEqual(['attach', 'deferProviderFrames']);
        // For a host that has the content document as text before it serves it.
        const host = win.exeExternalMediaHost as { deferProviderFrames(html: string): string };
        expect(host.deferProviderFrames('<iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>')).toBe(
            '<iframe data-exe-embed-src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>',
        );
    });
});
