import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    EXTERNAL_MEDIA_CHILD_PATH,
    addExternalMediaChild,
    inlineResources,
} from './previewResources.js';
import {
    attachPreviewMedia,
    fetchExternalMediaChild,
    loadExternalMediaHost,
} from './previewExternalMedia.js';

const CHILD = '/* child */window.exeExternalMediaChild={};';
const DIST = '/app/common/exe_external_media/dist/';
const text = entry => (typeof entry === 'string' ? entry : new TextDecoder().decode(entry));
const count = (haystack, needle) => haystack.split(needle).length - 1;

describe('addExternalMediaChild', () => {
    it('keeps form templates as fragments and the injected player under build control', () => {
        const template = '<div class="exe-form-container">{content}</div>';
        const page = '<div data-idevice-path="../idevices/form/" data-idevice-template="form.html"></div>';
        const files = addExternalMediaChild({
            'html/page.html': page,
            'idevices/form/form.html': new TextEncoder().encode(template),
            'idevices/form/help.html': '<html><head></head><body>Help</body></html>',
            'content/resources/form.html': '<p>Standalone</p>',
            [EXTERNAL_MEDIA_CHILD_PATH]: 'package copy',
        }, CHILD);
        expect(files[EXTERNAL_MEDIA_CHILD_PATH]).toBe(CHILD);
        expect(files['idevices/form/form.html']).toBe(template);
        for (const path of ['html/page.html', 'idevices/form/help.html', 'content/resources/form.html']) {
            expect(count(files[path], EXTERNAL_MEDIA_CHILD_PATH)).toBe(1);
        }
        const html = inlineResources(files['html/page.html'], files, new Map(), 'html/page.html');
        expect(html).toContain('data-idevice-template="&lt;div class=&quot;exe-form-container&quot;&gt;{content}&lt;/div&gt;"');
        expect(html).not.toContain('package copy');
    });

    it('adds the child file to the snapshot under libs/', () => {
        const output = addExternalMediaChild({ 'index.html': '<html><head></head><body></body></html>' }, CHILD);

        expect(EXTERNAL_MEDIA_CHILD_PATH).toBe('libs/exe-external-media-child.min.js');
        expect(output[EXTERNAL_MEDIA_CHILD_PATH]).toBe(CHILD);
    });

    it('puts one script tag in every HTML entry, relative to the entry depth', () => {
        const page = '<html><head><title>t</title></head><body><p>x</p></body></html>';
        const output = addExternalMediaChild(
            {
                'index.html': new TextEncoder().encode(page),
                'html/page.html': page,
                'content/resources/site/deep/a.xhtml': page,
            },
            CHILD,
        );

        const root = text(output['index.html']);
        expect(root).toContain('<head><script src="libs/exe-external-media-child.min.js"></script><title>');
        expect(count(root, 'exe-external-media-child.min.js')).toBe(1);

        const nested = text(output['html/page.html']);
        expect(nested).toContain('<head><script src="../libs/exe-external-media-child.min.js"></script>');
        expect(count(nested, 'exe-external-media-child.min.js')).toBe(1);

        expect(text(output['content/resources/site/deep/a.xhtml'])).toContain(
            '<head><script src="../../../../libs/exe-external-media-child.min.js"></script>',
        );
    });

    it('appends the tag to an HTML entry that has no head, leaving what precedes it alone', () => {
        const page = '<!DOCTYPE html><html><body><p>x</p></body></html>';
        const output = addExternalMediaChild({ 'index.html': page }, CHILD);

        expect(text(output['index.html'])).toBe(`${page}<script src="libs/exe-external-media-child.min.js"></script>`);
    });

    it('does not add a second tag to an entry that already has it', () => {
        const once = addExternalMediaChild({ 'html/page.html': '<html><head></head><body></body></html>' }, CHILD);
        const twice = addExternalMediaChild(once, CHILD);

        expect(count(text(twice['html/page.html']), 'exe-external-media-child.min.js')).toBe(1);
        expect(twice['html/page.html']).toBe(once['html/page.html']);
    });

    /** Which frames are a provider's is the host bundle's to say, so that is whose function decides. */
    it('passes every HTML entry through the function that sets provider frames aside', () => {
        const embed = '<iframe src="https://www.youtube.com/embed/abc" width="560" height="315"></iframe>';
        const defer = html => html.replace('<iframe src=', '<iframe data-exe-embed-src=');
        const output = addExternalMediaChild(
            { 'index.html': `<html><head></head><body>${embed}</body></html>`, 'libs/a.js': embed },
            CHILD,
            defer,
        );

        expect(text(output['index.html'])).toContain('<iframe data-exe-embed-src="https://www.youtube.com/embed/abc"');
        expect(text(output['index.html'])).toContain('exe-external-media-child.min.js');
        expect(output['libs/a.js']).toBe(embed);
    });

    it('returns entries that are not HTML by reference', () => {
        const css = new Uint8Array([1, 2, 3]);
        const png = new Uint8Array([137, 80, 78, 71]).buffer;
        const js = 'var html = "</head>";';
        const output = addExternalMediaChild({ 'theme/style.css': css, 'content/a.png': png, 'libs/common.js': js }, CHILD);

        expect(output['theme/style.css']).toBe(css);
        expect(output['content/a.png']).toBe(png);
        expect(output['libs/common.js']).toBe(js);
    });
});

describe('editor assets', () => {
    beforeEach(() => {
        window.eXeLearning = { version: 'v4.1.0+build 7', app: { getBasePath: () => '/exe' } };
    });

    afterEach(() => {
        vi.restoreAllMocks();
        delete window.exeExternalMediaHost;
        delete window.eXeLearning;
    });

    describe('fetchExternalMediaChild', () => {
        it('reads the child from the editor assets, under the base path and with the version', async () => {
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, text: async () => CHILD });

            await expect(fetchExternalMediaChild()).resolves.toBe(CHILD);

            expect(fetchSpy).toHaveBeenCalledWith(
                `/exe${DIST}exe-external-media-child.min.js?v=${encodeURIComponent('v4.1.0+build 7')}`,
            );
        });

        it('works without a base path or a version', async () => {
            window.eXeLearning = {};
            const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, text: async () => CHILD });

            await fetchExternalMediaChild();

            expect(fetchSpy).toHaveBeenCalledWith(`${DIST}exe-external-media-child.min.js`);
        });

        it('rejects when the asset is not served', async () => {
            vi.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: false, status: 404 });

            await expect(fetchExternalMediaChild()).rejects.toThrow('404');
        });
    });

    describe('loadExternalMediaHost', () => {
        it('returns the host that is already on the page without loading anything', async () => {
            const host = { attach: vi.fn() };
            window.exeExternalMediaHost = host;
            const append = vi.spyOn(document.head, 'appendChild');

            await expect(loadExternalMediaHost()).resolves.toBe(host);
            expect(append).not.toHaveBeenCalled();
        });

        it('uses the detached document and its host even if the editor already has one', async () => {
            window.exeExternalMediaHost = { attach: vi.fn() };
            window.eXeLearning.app.getBasePath = () => '.';
            vi.spyOn(document, 'baseURI', 'get').mockReturnValue('https://host.example/editor/');
            const tab = { document: document.implementation.createHTMLDocument() };
            const append = vi.spyOn(tab.document.head, 'appendChild').mockImplementation(node => node);
            const pending = loadExternalMediaHost(tab);
            const script = append.mock.calls[0][0];
            expect(script.getAttribute('src')).toContain('https://host.example/editor/app/common/exe_external_media/');
            tab.exeExternalMediaHost = { attach: vi.fn() };
            script.onload();
            await expect(pending).resolves.toBe(tab.exeExternalMediaHost);
        });

        it('loads the host bundle as a classic script and resolves with what it published', async () => {
            const append = vi.spyOn(document.head, 'appendChild').mockImplementation(node => node);
            const pending = loadExternalMediaHost();

            const script = append.mock.calls[0][0];
            expect(script.tagName).toBe('SCRIPT');
            expect(script.getAttribute('src')).toBe(
                `${new URL(document.baseURI).origin}/exe${DIST}exe-external-media-host.min.js?v=${encodeURIComponent('v4.1.0+build 7')}`,
            );
            expect(script.type).not.toBe('module');

            const host = { attach: vi.fn() };
            window.exeExternalMediaHost = host;
            script.onload();
            await expect(pending).resolves.toBe(host);
        });

        it('rejects and removes its script when the bundle cannot be loaded', async () => {
            const append = vi.spyOn(document.head, 'appendChild').mockImplementation(node => node);
            const pending = loadExternalMediaHost();
            const script = append.mock.calls[0][0];
            const remove = vi.spyOn(script, 'remove');

            script.onerror();

            await expect(pending).rejects.toThrow('External media host');
            expect(remove).toHaveBeenCalled();
        });
    });
});

describe('attachPreviewMedia', () => {
    const host = { attach: (_frame, options) => options };

    beforeEach(() => {
        globalThis._ = vi.fn(key => `[${key}]`);
    });

    afterEach(() => {
        delete globalThis._;
    });

    it('translates every label of the host panel, keyed by its English source', () => {
        const panel = document.createElement('div');
        const options = attachPreviewMedia(host, document.createElement('iframe'), panel);
        expect(options).toMatchObject({ panel, inline: true, policy: { strict: true } });
        expect(options.strings).toEqual({
            'Video player': '[Video player]',
            Close: '[Close]',
            'Close video': '[Close video]',
            'Play video': '[Play video]',
            'Open in a new window': '[Open in a new window]',
            'This content cannot be shown here.': '[This content cannot be shown here.]',
            'The browser paused the video. Press Play to continue.':
                '[The browser paused the video. Press Play to continue.]',
        });
    });

    describe('against the shipped host bundle', () => {
        const bundle = readFileSync(
            join(process.cwd(), 'public/app/common/exe_external_media/dist/exe-external-media-host.min.js'),
            'utf8',
        );

        afterEach(() => {
            delete window.exeExternalMediaHost;
            document.body.innerHTML = '';
        });

        it('names only labels the bundle really has', () => {
            const { strings } = attachPreviewMedia(host, document.createElement('iframe'), document.createElement('div'));
            for (const label of Object.keys(strings)) expect(bundle).toContain(label);
        });

        /** Nothing is asked of a provider while the snapshot loads, and no other embed is touched. */
        it('sets a provider frame aside with the bundle\'s own function, and leaves every other embed as written', () => {
            new Function(bundle)();
            const video = '<iframe src="https://www.youtube.com/embed/aqz-KE-bpKQ" width="560"></iframe>';
            const applet = '<iframe src="https://www.geogebra.org/material/iframe/id/abc" width="560"></iframe>';
            const output = addExternalMediaChild(
                { 'index.html': `<html><head></head><body>${video}${applet}</body></html>` },
                CHILD,
                window.exeExternalMediaHost.deferProviderFrames,
            );

            const html = text(output['index.html']);
            expect(html).toContain('<iframe data-exe-embed-src="https://www.youtube.com/embed/aqz-KE-bpKQ" width="560">');
            expect(html).not.toContain(' src="https://www.youtube.com');
            expect(html).toContain(applet);
        });

        it('is answered by the attach() and detach() the preview panel calls', () => {
            new Function(bundle)(); // a classic script: it publishes itself on the window
            const iframe = document.body.appendChild(document.createElement('iframe'));
            const panel = document.body.appendChild(document.createElement('div'));

            const attached = attachPreviewMedia(window.exeExternalMediaHost, iframe, panel);

            expect(typeof attached.detach).toBe('function');
            expect(() => attached.detach()).not.toThrow();
            expect(panel.childElementCount).toBe(0);
        });
    });
});
