import { afterAll, describe, expect, it } from 'bun:test';

/**
 * As with the child bootstrap: module-level side effects on the real `window`, exercised
 * by installing a stub global and importing once. The behaviour lives in `host-entry.ts`.
 *
 * The counter is wired in BEFORE the import, so what it records is what merely loading
 * the bundle did to the page.
 */
const installed: string[] = [];

const win: Record<string, unknown> = {
    location: { origin: 'https://lms.example' },
    document: {},
    addEventListener: (type: string) => installed.push(type),
    removeEventListener: () => {},
};

const globals = globalThis as { window?: unknown };
const savedWindow = globals.window;
afterAll(() => {
    if (savedWindow === undefined) delete globals.window;
    else globals.window = savedWindow;
});
globals.window = win;
await import('./host-bundle');

describe('the host bundle bootstrap', () => {
    it('publishes its one global', () => {
        expect(typeof (win.exeExternalMediaHost as { attach?: unknown })?.attach).toBe('function');
        expect(Object.keys(win).filter(name => /^exe/.test(name))).toEqual(['exeExternalMediaHost']);
    });

    /**
     * The host must NOT start itself. Which frame it answers, and what it will show, are
     * the embedding page's decisions. It is also why a page can load this bundle and pay
     * nothing for it: no listener until it attaches.
     */
    it('touches nothing on the page until it is asked to', () => {
        expect(installed).toEqual([]);
    });

    it('listens once the page names a content frame', () => {
        (win.exeExternalMediaHost as { attach(frame: unknown): unknown }).attach({ contentWindow: {} });

        expect(installed).toEqual(['message']);
    });
});
