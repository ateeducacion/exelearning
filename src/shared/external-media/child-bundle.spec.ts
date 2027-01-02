import { afterAll, describe, expect, it } from 'bun:test';

/**
 * The bootstrap is module-level side effects on the real `window`, so it is exercised by
 * installing a stub global and importing it exactly once — which is also why everything
 * asserted here is about WHEN things happen, not what they do. The behaviour behind it
 * lives in `child-entry.ts` and is tested there.
 */
const posted: unknown[] = [];
const documentListeners: { type: string; fn: () => void }[] = [];
let scans = 0;

const win: Record<string, unknown> = {
    parent: { postMessage: (message: unknown) => posted.push(message) },
    origin: 'null', // opaque over https: a sandboxed document, so the child is willing to start
    location: { href: 'https://lms.example/content/page.html' },
    document: {
        cookie: '',
        // Still parsing, which is the case that decides whether it defers.
        readyState: 'loading',
        documentElement: {},
        querySelector: () => null,
        body: {
            querySelectorAll: () => {
                scans += 1;
                return [];
            },
            querySelector: () => null,
        },
        addEventListener: (type: string, fn: () => void) => documentListeners.push({ type, fn }),
    },
    addEventListener: () => {},
};
// A sandboxed document's storage: reading it throws.
Object.defineProperty(win, 'localStorage', {
    configurable: true,
    get() {
        throw new Error('SecurityError');
    },
});

const globals = globalThis as { window?: unknown };
const savedWindow = globals.window;
afterAll(() => {
    if (savedWindow === undefined) delete globals.window;
    else globals.window = savedWindow;
});
globals.window = win;
await import('./child-bundle');

describe('the child bundle bootstrap', () => {
    /** An iDevice looks this up by name; it must exist from the first tick. */
    it('publishes its one global immediately, without waiting for the document', () => {
        const child = win.exeExternalMediaChild as { media?: { openMedia?: unknown } };

        expect(typeof child.media?.openMedia).toBe('function');
        expect(Object.keys(win).filter(name => /^exe/.test(name))).toEqual(['exeExternalMediaChild']);
    });

    /** The scripts that follow it in the page read storage as they load. */
    it('has given the page a storage that works before any other script runs', () => {
        const storage = win.localStorage as Storage;

        storage.setItem('a', '1');
        expect(storage.getItem('a')).toBe('1');
    });

    /**
     * The facades have to be in place before the page is painted, or a reader watches
     * broken embeds turn into them. Waiting for `load` would be too late; not waiting at
     * all would scan a body that does not exist yet.
     */
    it('waits for DOMContentLoaded before it scans', () => {
        expect(documentListeners.map(l => l.type)).toEqual(['DOMContentLoaded']);
        expect(scans).toBe(0);
    });

    /** Nothing is said to the host until a learner asks for something. */
    it('scans once the document is ready, and announces itself to nobody', () => {
        documentListeners.forEach(l => l.fn());

        expect(scans).toBe(1);
        expect(posted).toEqual([]);
    });
});
