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

    describe('from one page of the package to the next', () => {
        function next(name = '', path = 'index.html') {
            let click: (event: unknown) => void;
            const location = new URL(path, 'https://school.example/course/');
            const win = Object.assign(sandboxed(), {
                name,
                location,
                origin: 'null',
                addEventListener: (_: string, handler: typeof click) => {
                    click = handler;
                },
            }) as unknown as Window;
            installMemoryStorage(win);
            function follow(href: string, target = '') {
                const link = Object.assign(new URL(href, location), { target, hasAttribute: () => false });
                click({ target: { closest: () => link } });
                return win.name;
            }
            return Object.assign(win, { follow });
        }

        it('keeps the name clear during edits and when leaving the course', () => {
            const page = next('host');
            page.localStorage.setItem('dataEvaluation-1', 'progress');
            expect(page.name).toBe('host');
            for (const href of ['#chapter', '../other/index.html', 'https://other.example/course/a.html', 'a.pdf']) {
                expect(page.follow(href)).toBe('host');
            }
            expect(page.follow('html/x.html', '_blank')).toBe('host');
        });

        it('uses the private bootstrap channel in the standalone reader', () => {
            let state = '';
            const open = () => {
                const win = Object.assign(sandboxed(), {
                    name: 'host',
                    __exeStorage: {
                        state,
                        save(value: string) {
                            state = value;
                        },
                    },
                }) as unknown as Window;
                installMemoryStorage(win);
                return win;
            };
            const page = open();
            expect('__exeStorage' in page).toBe(false);
            page.sessionStorage.setItem('tab', 'one');
            expect(page.name).toBe('host');
            expect(open().sessionStorage.getItem('tab')).toBe('one');
        });

        it('passes progress on a search result for this page but leaves fragment-only links alone', () => {
            const page = next('host', 'html/page.html?q=one');
            page.localStorage.setItem('progress', '7');
            expect(page.follow('page.html?q=one#result')).toBe('host');
            const reopened = next(page.follow('?q=two#result'), 'html/page.html?q=two');
            expect(reopened.localStorage.getItem('progress')).toBe('7');
            expect(reopened.name).toBe('host');
        });

        it('keeps what was stored, each storage its own', () => {
            const first = next('');
            first.localStorage.setItem('dataEvaluation-1', '{"score":7}');
            first.localStorage.setItem('gone', 'x');
            first.localStorage.removeItem('gone');
            first.sessionStorage.setItem('tab', 'á\n"');

            const second = next(first.follow('html/page.html'), 'html/page.html');
            expect(second.name).toBe('');
            expect(second.localStorage.getItem('dataEvaluation-1')).toBe('{"score":7}');
            expect(second.localStorage.length).toBe(1);
            expect(second.sessionStorage.getItem('tab')).toBe('á\n"');
            second.localStorage.clear();
            expect(next(second.follow('../index.html')).localStorage.length).toBe(0);
        });

        it('leaves in the name what a host put there, such as the SCORM state of Moodle', () => {
            const scorm = 'exelearning-scorm:{"cmi":{}}';
            const win = next(scorm);
            win.localStorage.setItem('a', '1');
            expect(win.name.split('\n')[0]).toBe(scorm);
            win.name = 'exelearning-scorm:{"cmi":{"x":1}}';
            win.localStorage.setItem('b', '2');
            const name = win.follow('html/page.html');
            expect(name).toStartWith('exelearning-scorm:{"cmi":{"x":1}}\n');
            const second = next(name, 'html/page.html');
            expect(second.localStorage.getItem('a')).toBe('1');
            expect(second.name).toBe('exelearning-scorm:{"cmi":{"x":1}}');
        });

        it('starts empty when the name holds something else', () => {
            for (const name of ['\nexe-storage:{', '\nexe-storage:null', '\nexe-storage:[1,{"a":1}]', 'author']) {
                expect(next(name).localStorage.length).toBe(0);
            }
        });
    });
});
