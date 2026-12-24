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

    it('moves only the current passive embed within the trusted frame, leaving driven playback separate', async () => {
        Object.assign(dom.window, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
        const host = attachWith({ panel, inline: true });
        const doc = dom.window.document;
        const slot = { top: 10, left: 5, width: 400, height: 236 };
        const open = { action: 'open', provider: 'youtube', videoId: 'aqz-KE-bpKQ', playbackId: 'playing' };
        await command({ ...open, passive: true, slot });
        const mount = doc.querySelector<HTMLElement>('.exe-media-inline')!;
        const player = mount.querySelector('iframe')!;
        expect(panel.childElementCount).toBe(0);
        const bar = () => mount.querySelector('.exe-media-panel__bar');
        const provider = (event: string, info: number) => {
            const message = { source: player.contentWindow, origin: new URL(player.src).origin, data: { event, info } };
            listeners.forEach(receive => receive(message));
        };
        expect(bar()).toBeNull();
        provider('onError', 150);
        expect(bar()?.querySelector('a')?.href).toBe('https://www.youtube.com/watch?v=aqz-KE-bpKQ');
        provider('onStateChange', 1);
        expect(bar()).toBeNull();
        expect(mount.style.top).toBe('10px');
        const move = { action: 'place', slot: { ...slot, top: -42 } };
        await command({ ...move, playbackId: 'old' });
        expect(mount.style.top).toBe('10px');
        await command({ ...move, playbackId: 'playing' });
        expect(mount.style.top).toBe('-42px');
        expect(mount.querySelector('iframe')).toBe(player);
        await command({ ...open, playbackId: 'next' });
        expect(doc.querySelector('.exe-media-clip')).toBeNull();
        expect(panel.querySelector('iframe')).not.toBeNull();
        host.detach();
        expect(panel.querySelector('iframe')).toBeNull();
    });

    /**
     * The whole path over a real page and real ports: a game opens its video before it has a
     * place for it, shows it under a layer of its own, and asks for the next one.
     */
    it('plays a video an activity drives in the activity’s own place, in one player from question to question', async () => {
        Object.assign(dom.window, { requestAnimationFrame: () => 0, cancelAnimationFrame: () => {} });
        attachWith({ panel, inline: true });
        const doc = dom.window.document;
        const open = { action: 'open', provider: 'youtube', videoId: 'aqz-KE-bpKQ', playbackId: 'game' };
        await command({ ...open, hidden: true, controls: false, autoplay: true });

        const mount = doc.querySelector<HTMLElement>('.exe-media-clip > .exe-media-inline')!;
        const player = mount.querySelector('iframe')!;
        expect(panel.childElementCount).toBe(0);
        expect(doc.querySelector('.exe-media-float')).toBeNull();
        expect(mount.style.opacity).toBe('0');
        expect(new URL(player.src).searchParams.get('controls')).toBe('0');
        expect(doc.activeElement).toBe(doc.body);
        const sent: unknown[] = [];
        Object.defineProperty(player, 'contentWindow', {
            value: { postMessage: (message: string) => sent.push(JSON.parse(message)) },
        });
        const provider = (data: unknown) => {
            const message = { source: player.contentWindow, origin: new URL(player.src).origin, data };
            listeners.forEach(receive => receive(message));
        };
        provider({ event: 'onReady' });
        await tick();
        expect(events).toEqual([expect.objectContaining({ action: 'ready', playbackId: 'game', inline: true })]);

        const slot = { left: 40, top: 60, width: 320, height: 180 };
        await command({ action: 'place', playbackId: 'game', slot, through: true });
        expect(mount.style).toMatchObject({ left: '40px', top: '60px', opacity: '', pointerEvents: 'none' });
        expect(player.parentElement?.hasAttribute('inert')).toBe(true);

        sent.length = 0;
        await command({ action: 'load', playbackId: 'game', videoId: 'M7lc1UVf-VE', start: 12 });
        expect(sent).toEqual([{ event: 'command', func: 'loadVideoById', args: ['M7lc1UVf-VE', 12] }]);
        expect(mount.querySelector('iframe')).toBe(player);

        // The owner of that one does not let it be embedded: the activity's own answer is under the player.
        events.length = 0;
        provider({ event: 'onError', info: 150 });
        await tick();
        expect(events).toEqual([
            expect.objectContaining({ action: 'error', code: '150', fatal: true, playbackId: 'game' }),
        ]);
        expect(doc.querySelector('.exe-media-clip')).toBeNull();
    });

    it('floats the player on the page when it was given no container', async () => {
        attachWith();
        await command({ action: 'open', provider: 'vimeo', videoId: '76979871' });

        expect(panel.children).toHaveLength(0);
        expect(dom.window.document.querySelector('body > .exe-media-float iframe')).not.toBeNull();
        expect(dom.window.document.querySelector('dialog')).toBeNull();
    });

    it('keeps driven players inside the frame wrapper when it enters fullscreen', async () => {
        panel.append(frame);
        const host = attachWith({ inline: true });
        await command({ action: 'open', provider: 'youtube', videoId: 'aqz-KE-bpKQ' });
        expect(panel.querySelector('.exe-media-float iframe')).not.toBeNull();
        host.detach();
        expect(panel.querySelector('.exe-media-float')).toBeNull();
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

    it('closes for a host overlay and can replay on the same live channel', async () => {
        const handle = attachWith({ panel });
        const open = { action: 'open', provider: 'youtube', videoId: 'aqz-KE-bpKQ', playbackId: 'v1' };
        await command(open);
        expect(panel.querySelector('iframe')).not.toBeNull();
        handle.close();
        handle.close();
        await tick();
        expect(panel.querySelector('iframe')).toBeNull();
        expect(events).toEqual([expect.objectContaining({ action: 'closed', playbackId: 'v1' })]);
        await command({ ...open, playbackId: 'v2' });
        expect(panel.querySelector('iframe')).not.toBeNull();
        handle.detach();
    });

    it.each(['close', 'detach'] as const)('cancels pending focus when the host calls %s', async action => {
        const host = attachWith({ panel });
        await command({ action: 'open', provider: 'dailymotion', videoId: 'x8abcd1', passive: true });
        (panel.querySelector('.exe-media-panel__close') as HTMLElement).click();
        host[action]();
        await tick();
        expect(dom.window.document.activeElement).not.toBe(frame);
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
    it('attaches once and never lets a stale handle detach a new session', () => {
        publishHost(win);
        const api = win.exeExternalMediaHost as { attach(frame: HTMLIFrameElement): { detach(): void } };
        const first = api.attach(frame);
        expect(api.attach(frame)).toBe(first);
        expect(listeners).toHaveLength(1);
        first.detach();
        const next = api.attach(frame);
        first.detach();
        expect(listeners).toHaveLength(1);
        next.detach();
        expect(listeners).toHaveLength(0);
    });

    it('observes only named isolated frames and releases replacements and removed trees', async () => {
        publishHost(win);
        const api = win.exeExternalMediaHost as { observe(selector: string): { detach(): void } };
        const selector = 'section > iframe[sandbox]';
        const doc = dom.window.document;
        frame.setAttribute('sandbox', 'allow-scripts');
        panel.innerHTML = '<section><iframe sandbox="allow-scripts allow-forms"></iframe></section>';
        const watcher = api.observe(selector);
        publishHost(win);
        expect(win.exeExternalMediaHost).toBe(api);
        expect(api.observe(selector)).toBe(watcher);
        expect(listeners).toHaveLength(1);
        const first = listeners[0];
        const section = panel.querySelector('section')!;
        section.append(frame);
        await tick();
        expect(listeners).toHaveLength(2);
        for (const token of ['allow-same-origin', 'allow-popups', 'allow-top-navigation', 'ALLOW-SAME-ORIGIN']) {
            frame.setAttribute('sandbox', 'allow-scripts ' + token);
            await tick();
            expect(listeners).toEqual([first]);
            frame.setAttribute('sandbox', 'allow-scripts allow-downloads');
            await tick();
            expect(listeners).toHaveLength(2);
        }
        section.remove();
        doc.body.append(section);
        await tick();
        expect(listeners).toHaveLength(2);
        expect(listeners).not.toContain(first);
        section.remove();
        await tick();
        expect(listeners).toHaveLength(0);
        panel.innerHTML = '<div><section><iframe sandbox="allow-scripts"></iframe></section></div>';
        await tick();
        expect(listeners).toHaveLength(1);
        watcher.detach();
        doc.body.append(section);
        await tick();
        expect(listeners).toHaveLength(0);
        const next = api.observe(selector);
        watcher.detach();
        expect(listeners).toHaveLength(3);
        next.detach();
        expect(listeners).toHaveLength(0);
    });

    it('publishes the viewer under the established global', () => {
        publishHost(win);

        expect(Object.keys(win.exeExternalMediaHost as object)).toEqual(['attach', 'observe', 'deferProviderFrames']);
        // For a host that has the content document as text before it serves it.
        const host = win.exeExternalMediaHost as { deferProviderFrames(html: string): string };
        expect(host.deferProviderFrames('<iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>')).toBe(
            '<iframe data-exe-embed-src="https://www.youtube.com/embed/aqz-KE-bpKQ"></iframe>',
        );
    });
});
