/**
 * Web storage for a sandboxed document.
 *
 * In a document without an origin, reading `localStorage` or `sessionStorage` throws.
 * eXeLearning's own export scripts read them as they start (the evaluation report, the
 * teacher mode, the accessibility toolbar) and so does much of what authors write, so one
 * uncaught error there stops an iDevice that has nothing to do with storage. The page is
 * given one that works and lasts as long as the page does: what a learner would have in a
 * private window. Nothing is shared with the host, and nothing outlives the document.
 *
 * A storage that can be read is left exactly as it is.
 */

/** As much of `Storage` as a script can call. Keys are data, never properties. */
function createMemoryStorage(): Storage {
    const items = new Map<string, string>();
    return {
        get length() {
            return items.size;
        },
        key: index => Array.from(items.keys())[index] ?? null,
        getItem: key => items.get(String(key)) ?? null,
        setItem: (key, value) => void items.set(String(key), String(value)),
        removeItem: key => void items.delete(String(key)),
        clear: () => items.clear(),
    };
}

export function installMemoryStorage(win: object): void {
    for (const name of ['localStorage', 'sessionStorage']) {
        try {
            void (win as Record<string, unknown>)[name];
        } catch {
            try {
                Object.defineProperty(win, name, { configurable: true, value: createMemoryStorage() });
            } catch {
                // The window will not take one: storage throws there, as it did.
            }
        }
    }
}
