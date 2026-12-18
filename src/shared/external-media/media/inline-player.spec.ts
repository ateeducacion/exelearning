import { describe, expect, it } from 'bun:test';
import { JSDOM } from 'jsdom';
import { inlinePlayer } from './inline-player';

const slot = { left: 0, top: 10, width: 400, height: 236 };

describe('inline player', () => {
    it('clips all placement to the frame content box and restores the host on close', () => {
        const { window } = new JSDOM('<div style="position:static"><iframe></iframe></div>');
        const frame = window.document.querySelector('iframe')!;
        const parent = frame.parentElement!;
        let fit = () => {};
        let closed = false;
        Object.assign(window, {
            ResizeObserver: class {
                constructor(callback: () => void) {
                    fit = callback;
                }
                observe() {}
                disconnect() {
                    closed = true;
                }
            },
        });
        let width = 520;
        Object.defineProperties(frame, {
            offsetLeft: { value: 10 },
            offsetTop: { value: 20 },
            clientLeft: { value: 2 },
            clientTop: { value: 3 },
            clientWidth: { get: () => width },
            clientHeight: { value: 300 },
        });
        const player = inlinePlayer(frame, slot)!;
        const clip = player.mount.parentElement!;
        expect(parent.style.position).toBe('relative');
        expect(clip.style.clipPath).toBe('xywh(0px 10px 400px 236px)');
        expect(clip.style.overflow).toBe('clip');
        expect(clip.style.contain).toBe('paint');
        expect(clip.style.pointerEvents).toBe('none');
        expect(clip.style.left).toBe('12px');
        expect(clip.style.top).toBe('23px');
        expect(clip.style.height).toBe('300px');
        expect(clip.style.width).toBe('520px');
        player.place({ left: -100, top: -50, width: 8192, height: 8192 });
        expect(clip.style.left).toBe('12px');
        expect(clip.style.width).toBe('520px');
        expect(clip.style.clipPath).toBe('xywh(-100px -50px 8192px 8192px)');
        expect(player.mount.style.left).toBe('-100px');
        width = 320;
        fit();
        expect(clip.style.width).toBe('320px');
        player.remove();
        expect(clip.isConnected).toBe(false);
        expect(closed).toBe(true);
        expect(parent.style.position).toBe('static');
        expect(frame.isConnected).toBe(true);
        window.close();
    });

    it('preserves the panel fallback without a host element or resize support', () => {
        const { window } = new JSDOM('<iframe></iframe>');
        const frame = window.document.querySelector('iframe')!;
        Object.assign(window, { ResizeObserver: undefined });
        expect(inlinePlayer(frame, slot)).toBeUndefined();
        frame.remove();
        expect(inlinePlayer(frame, slot)).toBeUndefined();
        window.close();
    });
});
