/**
 * The export reads storage synchronously, even when the browser denies it.
 * A local reader carries progress on its private page channel. HTTP courses
 * hand it off only when following a link to another page of the package.
 */

const MARK = '\nexe-storage:';
const NAMES = ['localStorage', 'sessionStorage'] as const;

/** What the page before this one stored, as far as it can be read. */
function restore(state: string): Map<string, string>[] {
    try {
        const saved = JSON.parse(state || '[]');
        return NAMES.map((_, i) => new Map(Object.entries(saved[i] ?? {}).map(([k, v]) => [k, String(v)])));
    } catch {
        return NAMES.map(() => new Map());
    }
}

/** As much of `Storage` as a script can call. Keys are data, never properties. */
function createMemoryStorage(items: Map<string, string>, save: () => void): Storage {
    const change = (action: () => void) => {
        action();
        save();
    };
    return {
        get length() {
            return items.size;
        },
        key: index => Array.from(items.keys())[index] ?? null,
        getItem: key => items.get(String(key)) ?? null,
        setItem: (key, value) => change(() => items.set(String(key), String(value))),
        removeItem: key => change(() => items.delete(String(key))),
        clear: () => change(() => items.clear()),
    };
}

// An HTTP page cannot wait for the host before running its first script.
// Consume the handoff immediately. Leave Moodle's first line alone.
function httpStorage(win: Window, snapshot: () => string): string {
    const [host, state = ''] = win.name.split(MARK);
    if (win.name !== host) win.name = host;
    const here = win.location;
    const root = new URL(/\/html\/[^/]+$/i.test(here.pathname) ? '../' : './', here.href);
    win.addEventListener('click', event => {
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        const link = (event.target as Element | null)?.closest?.<HTMLAnchorElement>('a[href]');
        if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self')) return;
        if (link.origin !== root.origin || !link.pathname.startsWith(root.pathname)) return;
        const path = link.pathname.slice(root.pathname.length);
        if (!/^(?:html\/)?[^/]+\.x?html?$/i.test(path)) return;
        if (link.pathname === here.pathname && link.search === here.search) return;
        win.name = win.name.split(MARK)[0] + MARK + snapshot();
    });
    return state;
}

export function installMemoryStorage(target: object): void {
    const win = target as Window & { __exeStorage?: { state: string; save(value: string): void } };
    const channel = win.__exeStorage;
    const snapshot = (): string => JSON.stringify(stores.map(items => Object.fromEntries(items)));
    let state = channel?.state;
    if (channel) delete win.__exeStorage;
    else if (win.origin === 'null' && /^https?:$/.test(win.location?.protocol)) state = httpStorage(win, snapshot);
    const stores = restore(state ?? '');
    const save = () => channel?.save(snapshot());
    NAMES.forEach((name, i) => {
        try {
            void win[name];
        } catch {
            try {
                Object.defineProperty(win, name, { configurable: true, value: createMemoryStorage(stores[i], save) });
            } catch {
                // The window will not take one: storage throws there, as it did.
            }
        }
    });
}
