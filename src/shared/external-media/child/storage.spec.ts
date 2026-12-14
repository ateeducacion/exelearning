import { describe, expect, it } from 'bun:test';
import { installMemoryStorage } from './storage';

/** A window whose storage throws when read, as a sandboxed document's does. */
function sandboxed(): Record<string, unknown> {
    const win = {};
    for (const name of ['localStorage', 'sessionStorage']) {
        Object.defineProperty(win, name, {
            configurable: true,
            get() {
                throw new DOMException('The document is sandboxed', 'SecurityError');
            },
        });
    }
    return win;
}

describe('web storage for a sandboxed document', () => {
    it('gives the page a storage it can read and write where the real one throws', () => {
        const win = sandboxed() as { localStorage: Storage; sessionStorage: Storage };
        installMemoryStorage(win);

        expect(win.localStorage.getItem('a')).toBeNull();
        win.localStorage.setItem('a', '1');
        win.localStorage.setItem('n', 5 as never);
        expect(win.localStorage.getItem('a')).toBe('1');
        expect(win.localStorage.getItem('n')).toBe('5');
        expect(win.localStorage.length).toBe(2);
        expect(win.localStorage.key(0)).toBe('a');
        expect(win.localStorage.key(7)).toBeNull();
        expect(typeof win.localStorage).toBe('object');

        win.localStorage.removeItem('a');
        expect(win.localStorage.getItem('a')).toBeNull();
        win.localStorage.clear();
        expect(win.localStorage.length).toBe(0);
    });

    it('keeps the two apart, and a name that is also a method is only a key', () => {
        const win = sandboxed() as { localStorage: Storage; sessionStorage: Storage };
        installMemoryStorage(win);

        win.localStorage.setItem('getItem', 'x');
        win.sessionStorage.setItem('only', 'here');

        expect(win.localStorage.getItem('getItem')).toBe('x');
        expect(win.localStorage.getItem('only')).toBeNull();
        expect(win.localStorage.getItem('toString')).toBeNull();
    });

    /** A document that has its own storage keeps it: what it saved there is the learner's. */
    it('leaves a storage that works exactly as it is', () => {
        const real = { getItem: () => 'kept' };
        const win = { localStorage: real, sessionStorage: real };
        installMemoryStorage(win);

        expect(win.localStorage).toBe(real);
        expect(win.sessionStorage).toBe(real);
    });

    it('gives up quietly where the window will not take one', () => {
        const win = Object.freeze(sandboxed());

        expect(() => installMemoryStorage(win)).not.toThrow();
    });
});
