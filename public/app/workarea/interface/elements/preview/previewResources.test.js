import { describe, expect, it } from 'vitest';
import {
    collectImages,
    decodeEntry,
    indexLegacyNames,
    inlineResources,
    preparePreviewPage,
    isHtmlEntry,
    packageEntry,
    replacePdfEmbedsWithLinks,
} from './previewResources.js';

describe('snapshot entries', () => {
    describe('isHtmlEntry', () => {
        it.each(['index.html', 'html/page.htm', 'page.xhtml', 'HTML/PAGE.HTML'])('accepts %s', path => {
            expect(isHtmlEntry(path)).toBe(true);
        });

        it.each(['style.css', 'script.js', 'image.png', 'page.html.bak'])('rejects %s', path => {
            expect(isHtmlEntry(path)).toBe(false);
        });
    });

    describe('decodeEntry', () => {
        it('leaves missing references unresolved', () => {
            expect(decodeEntry(null)).toBeNull();
            expect(decodeEntry(undefined)).toBeNull();
        });

        it('passes a string through untouched', () => {
            expect(decodeEntry('<p>ya text</p>')).toBe('<p>ya text</p>');
        });

        /** Snapshot entries arrive as bytes or as text depending on where they came from. */
        it('decodes bytes as UTF-8', () => {
            const bytes = new TextEncoder().encode('<p>café</p>');

            expect(decodeEntry(bytes)).toBe('<p>café</p>');
        });

        it('decodes an ArrayBuffer, not just a view of one', () => {
            const bytes = new TextEncoder().encode('<p>café</p>');

            expect(decodeEntry(bytes.buffer)).toBe('<p>café</p>');
        });
    });
});

describe('package paths', () => {
    it('resolves encoded resources relative to their actual document, without basename guessing', () => {
        const files = { 'content/á b.png': 'image', 'content/sub/á b.png': 'other' };
        const find = ref => packageEntry(files, ref, 'content/sub/lesson.html')?.content;
        expect(find('../%C3%A1%20b.png?v=2#mark')).toBe('image');
        expect(find('./á b.png')).toBe('other');
        for (const ref of ['https://remote.test/content/á b.png', 'missing/á b.png', 'missing%', 'file:/other', 'javascript:void(0)']) {
            expect(find(ref)).toBeUndefined();
        }
        expect(packageEntry({}, 'constructor')?.content).toBeUndefined();
    });
});

describe('standalone resources', () => {
    it('only enables directory and case lookup for a legacy index and keeps exact names first', () => {
        const files = { 'dir/index.html': 'page', 'A.png': 'first', 'a.png': 'exact' };
        expect(packageEntry(files, 'dir/')).toBeUndefined();
        indexLegacyNames(files);
        expect(packageEntry(files, 'DIR/')?.content).toBe('page');
        expect(packageEntry(files, 'dir')?.content).toBe('page');
        expect(packageEntry(files, 'a.png')?.content).toBe('exact');
        expect(packageEntry(files, 'a.PNG')?.content).toBe('first');
        expect(packageEntry(files, 'missing.png')).toBeUndefined();
    });

    it('keeps packaged game paths and resolves MathJax extensions and fonts inside the frame', () => {
        const files = {
            'index.html': '<script src="libs/exe_math/tex-mml-svg.js"></script><div data-idevice-path="idevices/game/"></div>',
            'libs/exe_math/tex-mml-svg.js': 'main',
            'libs/exe_math/input/tex/extensions/cancel.js': 'extension',
            'libs/exe_math/fonts/dynamic/double-struck.js': 'glyph',
            'libs/exe_math/<end>.js': 'angle',
            'idevices/game/icon-3.svg': '<svg/>',
        };
        const inventory = collectImages(files, true);
        expect(inventory.images).toEqual([['idevices/game/icon-3.svg', 0]]);
        const { html, assets } = preparePreviewPage(files, inventory, 'index.html', '', 'PDF');
        expect(html).toContain('data-idevice-path="idevices/game/"');
        expect(html).toContain('src="exe-preview-asset:1"');
        expect(html).toContain('cancel.js":"exe-preview-asset:2');
        expect(html).toContain('double-struck.js":"exe-preview-asset:3');
        expect(html).not.toContain('<end>');
        expect(assets.size).toBe(5);
        expect(preparePreviewPage({}, inventory, 'empty.html', '', 'PDF')).toBeUndefined();
        delete files['libs/exe_math/tex-mml-svg.js'];
        expect(() => preparePreviewPage(files, inventory, 'index.html', '', 'PDF')).toThrow('MathJax');
    });
});

describe('inlineResources', () => {
    it('should inline CSS link tags', () => {
        const html = '<html><head><link rel="stylesheet" href="style.css"></head></html>';
        const files = { 'style.css': 'body { color: red; }' };

        const result = inlineResources(html, files, new Map());

        expect(result).toContain('<style>');
        expect(result).toContain('body { color: red; }');
        expect(result).not.toContain('<link');
    });

    it('should inline CSS link with reversed attribute order', () => {
        const html = '<html><head><link href="theme.css" rel="stylesheet"></head></html>';
        const files = { 'theme.css': '.theme { display: block; }' };

        const result = inlineResources(html, files, new Map());

        expect(result).toContain('<style>');
        expect(result).toContain('.theme { display: block; }');
    });

    it('should inline JS script tags', () => {
        const html = '<html><body><script src="app.js"></script></body></html>';
        const files = { 'app.js': 'console.log("hello")' };

        const result = inlineResources(html, files, new Map());

        expect(result).toContain('<script>');
        expect(result).toContain('console.log("hello")');
        expect(result).not.toContain('src="app.js"');
    });

    it('runs deferred package scripts after the markup, in source order', () => {
        const html = '<head><script src="first.js" defer></script><script defer="defer" src="second.js"></script>' +
            '<script src="sync.js" data-defer></script></head><body><main></main></body></html>';
        const result = inlineResources(html, { 'first.js': 'first()', 'second.js': 'second()', 'sync.js': 'sync()' }, new Map());
        expect(result).toMatch(/sync\(\)[\s\S]*<main>[\s\S]*first\(\)[\s\S]*second\(\)/);
    });

    describe('names with an apostrophe or an escaped character', () => {
        const bytes = new Uint8Array([1]);
        const run = (html, files) => {
            const assets = new Map();
            return [inlineResources(html, files, assets), assets.size];
        };
        const R = 'content/resources/';

        it.each([
            [`<img src="${R}l'aigua.png">`, `${R}l'aigua.png`],
            [`<img src='${R}a "b".png'>`, `${R}a "b".png`],
            [`<img src="${R}a&amp;b.png">`, `${R}a&b.png`],
            [`<img src="${R}l&#39;aigua.png">`, `${R}l'aigua.png`],
            [`<video src="media/l'eau.mp4"></video>`, `media/l'eau.mp4`],
            [`<a href="${R}l'eau.mp3">x</a>`, `${R}l'eau.mp3`],
            [`<div data-x="{&quot;url&quot;:&quot;${R}l'eau &amp; co.zip&quot;}"></div>`, `${R}l'eau & co.zip`],
            [`<p style="background:url(&quot;${R}l'eau.png&quot;)"></p>`, `${R}l'eau.png`],
            [`<style>p{background:url("${R}l'eau (1).png")}</style>`, `${R}l'eau (1).png`],
            [`<script>fetch("data/l'eau.json")</script>`, `data/l'eau.json`],
        ])('resolves %s', (html, path) => {
            const [output, size] = run(html, { [path]: bytes });
            expect(output).toContain('exe-preview-asset:0');
            // A link to media keeps its name, encoded, after the new address.
            expect(output).not.toContain(path.split('/').pop());
            expect(size).toBe(1);
        });

        it('goes past an empty reference to the next one', () => {
            const [output, size] = run(
                '<video src="" poster="a.png"></video><style>i{background:url()}b{background:url("")}p{background:url("b.png")}</style>',
                { 'a.png': bytes, 'b.png': new Uint8Array([2]) },
            );
            expect(size).toBe(2);
            expect(output).toContain('src="" poster="exe-preview-asset:1"');
            expect(output).toContain('url()}b{background:url("")}p{background:url("exe-preview-asset:0")');
        });

        it('inlines its style sheets and scripts, and finds its pages and PDF files', () => {
            const files = {
                "l'estil.css": 'p{color:red}', 'a&b.js': 'go()', "l'altra.html": '<p>x</p>', "l'arxiu.pdf": bytes,
            };
            expect(run(`<link rel="stylesheet" href="l'estil.css">`, files)[0]).toContain('color:red');
            expect(run('<script src="a&amp;b.js"></script>', files)[0]).toContain('go()');
            expect(run(`<iframe src="l'altra.html"></iframe>`, files)[0]).toBe('<iframe src="exe-preview-asset:0"></iframe>');
            const pdf = replacePdfEmbedsWithLinks(`<iframe src="l'arxiu.pdf"></iframe>`, files, 'index.html', 'PDF');
            expect(pdf).toContain('exe-preview-pdf-link');
            expect(pdf).not.toContain('<iframe');
        });
    });

    it('should leave tags unchanged when file not found', () => {
        const html = '<html><head><link rel="stylesheet" href="missing.css"><script src="unknown.js"></script></head></html>';
        const files = {};

        const result = inlineResources(html, files, new Map());

        expect(result).toContain('<link');
        expect(result).toContain('missing.css');
        expect(result).toBe(html);
    });

    it('should handle files with ArrayBuffer content for CSS/JS', () => {
        const html = '<html><head><link rel="stylesheet" href="style.css"></head></html>';
        const files = { 'style.css': new TextEncoder().encode('body { margin: 0; }') };

        const result = inlineResources(html, files, new Map());

        expect(result).toContain('<style>');
        expect(result).toContain('body { margin: 0; }');
    });

    it('should inline binary images as page-local references and skip data:, blob: and missing sources', () => {
        const html = '<img src="a.png"><img src="b.xyz"><img src="data:image/png;base64,AA=="><img src="blob:x"><img src="c.png">';
        const files = { 'a.png': new Uint8Array([1]), 'b.xyz': new Uint8Array([2]) };

        const result = inlineResources(html, files, new Map());

        expect(result).toBe(
            '<img src="exe-preview-asset:0"><img src="exe-preview-asset:1">' +
                '<img src="data:image/png;base64,AA=="><img src="blob:x"><img src="c.png">',
        );
    });

    describe('url() references inside inlined CSS', () => {
        const png = new Uint8Array([137, 80, 78, 71]);
        const pngRef = 'exe-preview-asset:0';
        const inline = (href, css, extraFiles = {}) =>
            inlineResources(`<head><link rel="stylesheet" href="${href}"></head>`, {
                'theme/style.css': css,
                ...extraFiles,
            }, new Map());

        it('should resolve theme url(img/icons.png) relative to the stylesheet, not the page', () => {
            const result = inline('../theme/style.css', '.nav { background: url(img/icons.png) no-repeat; }', {
                'theme/img/icons.png': png,
            });

            expect(result).toContain(`.nav { background: url("${pngRef}") no-repeat; }`);
        });

        it('should handle quoted forms, whitespace, query strings and hashes', () => {
            const svg = '<svg xmlns="http://www.w3.org/2000/svg"/>';
            const result = inline(
                'theme/style.css',
                "a{background:url('img/icons.png?v=2')} b{background:url( \"img/arrow.svg#x\" )}",
                { 'theme/img/icons.png': png, 'theme/img/arrow.svg': svg },
            );

            expect(result).toContain(`a{background:url("${pngRef}")}`);
            expect(result).toContain(`b{background:url("exe-preview-asset:1")}`);
        });

        it('should resolve ../ references from a stylesheet in a subfolder', () => {
            const result = inlineResources('<link rel="stylesheet" href="../libs/widget/css/widget.css">', {
                'libs/widget/css/widget.css': '.w{background:url(../img/w.gif)}',
                'libs/widget/img/w.gif': new Uint8Array([2]).buffer,
            }, new Map());

            expect(result).toContain('.w{background:url("exe-preview-asset:0")}');
        });

        it('should use font MIME types for @font-face sources', () => {
            const result = inline('theme/style.css', "@font-face{src:url('fonts/a.woff2')}", {
                'theme/fonts/a.woff2': new Uint8Array([1]),
            });

            expect(result).toContain('@font-face{src:url("exe-preview-asset:0")}');
        });

        it('should leave external, data, blob, absolute, fragment and missing references untouched', () => {
            const css = [
                'a{background:url(data:image/png;base64,AAAA)}',
                'b{background:url(blob:https://x.test/1)}',
                'c{background:url(https://cdn.test/a.png)}',
                'd{background:url(//cdn.test/a.png)}',
                'e{background:url(/files/a.png)}',
                'f{filter:url(#shadow)}',
                'g{background:url(img/missing.png)}',
            ].join('\n');

            const result = inline('theme/style.css', css);

            expect(result).toContain(css);
        });
    });

    it('delegates isolated downloads to the editor', () => {
        const src = 'libs/exe_elpx_download/exe_elpx_download.js';
        const source = '<script src="../' + src + '"> </script>';
        const files = { [src]: 'window.downloadElpx = fetchManifest;' };
        const opaque = inlineResources(source, files, new Map());
        expect(opaque).toContain('exe-download-elpx');
        expect(opaque).not.toContain('fetchManifest');
    });

    it('inlines root-relative "./" scripts and author style="url()" backgrounds', () => {
        // Measured on the static build: MathJax never rendered in the opaque document because
        // the export links it as `./libs/...` and the inliner only stripped `../`; an author
        // background in a style attribute was left pointing at the editor host (blocked by ORB).
        const files = {
            'libs/exe_math/tex-mml-svg.js': 'window.MathJaxLoaded = true;',
            'content/img/logo.png': new Uint8Array([137, 80, 78, 71]),
        };
        const html =
            '<script src="./libs/exe_math/tex-mml-svg.js"></script>' +
            '<p style="color:red;background-image:url(content/img/logo.png)">bg</p>';

        const result = inlineResources(html, files, new Map());

        expect(result).toContain('/app/common/exe_math/tex-mml-svg.js');
        // Single-quoted so the attribute's own double quotes survive.
        expect(result).toContain(`style="color:red;background-image:url('exe-preview-asset:0`);
        expect(result).not.toContain('url("data:');
        expect(packageEntry(files, './libs/exe_math/tex-mml-svg.js')?.content).toBe(files['libs/exe_math/tex-mml-svg.js']);
    });

    it('passes the exported JSON template as a single attribute to an offline iDevice', () => {
        const template = '<div class="exe-form-container">{content}</div>';
        const html = '<div data-idevice-path="../idevices/form/" data-idevice-type="form" data-idevice-template="form.html"></div>';
        const result = inlineResources(html, { 'idevices/form/form.html': template }, new Map());
        const box = document.createElement('div');
        box.innerHTML = result;
        expect(box.firstElementChild.getAttribute('data-idevice-template')).toBe(template);
        expect(box.querySelector('.exe-form-container')).toBeNull();
        expect(box.firstElementChild.getAttribute('data-idevice-path')).toBe('/files/perm/idevices/base/form/export/');
        expect(inlineResources(html, {}, new Map())).toContain('data-idevice-template="form.html"');
    });

    it('resolves local media in gallery data and keeps the original title and remote URLs', () => {
        const file = new Uint8Array([5]);
        const data = '&quot;img&quot;:&quot;content/resources/scene.jpg&quot;,&quot;title&quot;:&quot;Scene&quot;';
        const remote = '&quot;https://example.org/content/resources/scene.jpg&quot;';
        const html = '<div data-idevice-json-data="{' + data + '}">' + remote + '</div>';
        const result = inlineResources(html, { 'content/resources/scene.jpg': file }, new Map());
        expect(result).toBe(html.replace('content/resources/scene.jpg', 'exe-preview-asset:0'));
    });

    it('resolves a downloadable attachment in JSON while leaving an ordinary PDF link with the viewer', () => {
        const file = new Uint8Array([37, 80, 68, 70]);
        const files = { 'content/resources/notes.pdf': file };
        const assets = new Map();
        const html = '<div data-idevice-json-data="{&quot;url&quot;:&quot;../content/resources/notes.pdf&quot;}"></div>' +
            '<a href="content/resources/notes.pdf">Read</a>';

        const result = inlineResources(html, files, assets);
        expect(result).toBe(html.replace('../content/resources/notes.pdf', 'exe-preview-asset:0'));
        expect(assets.get(file).blob.size).toBe(file.length);
    });

    it('points MathJax and its fonts at the installed distribution in an opaque page', () => {
        const editor = 'https://test.example/site/editor/';
        const root = editor + 'app/common/exe_math';
        const scripts = '<script src="../libs/common.js"></script><script src="./libs/exe_math/tex-mml-svg.js"></script>';
        const output = inlineResources(scripts, { 'libs/common.js': 'init()' }, new Map(), 'index.html', editor);
        expect(output).toContain('window.MATHJAX_BASE_PATH="' + root + '"');
        expect(output).toContain('src="' + root + '/tex-mml-svg.js"');
    });

    it('reuses one image for a game media link and an image without rewriting unrelated links', () => {
        const assets = new Map();
        const image = new Uint8Array([5]);
        const files = { 'content/resources/scene.png': image, 'content/resources/ref.pdf': new Uint8Array([0]) };
        const other = '<a href="content/resources/ref.pdf">PDF</a><a href="https://example.org/content/resources/scene.png">External</a><a href="content/resources/missing.png">Missing</a>';
        const html = '<a href="../content/resources/scene.png" class="js-hidden">0</a><img src="content/resources/scene.png">' + other;
        const result = inlineResources(html, files, assets);
        expect(result).toBe('<a href="exe-preview-asset:0" class="js-hidden">0</a><img src="exe-preview-asset:0">' + other);
        expect(assets.get(image).blob.type).toBe('image/png');
        expect(assets.size).toBe(1);
    });

    it('resolves active package subdocuments only in the opaque frame and keeps PDF handling separate', () => {
        const assets = new Map();
        const svg = new Uint8Array([0]);
        const files = {
            'content/resources/card.html': '<p>card</p>',
            'content/resources/icon.svg': svg,
            'content/resources/scene.glb': new Uint8Array([1]),
            'content/resources/page.pdf': new Uint8Array([2]),
        };
        const original = '<iframe src="../content/resources/card.html"></iframe><object data="content/resources/icon.svg"></object>' +
            '<span data-magnifysrc="content/resources/icon.svg" data-model-src="./content/resources/scene.glb"></span>' +
            '<iframe src="content/resources/page.pdf"></iframe><a href="content/resources/card.html">Page</a>';
        const html = inlineResources(original, files, assets);
        expect(html).toContain('<iframe src="exe-preview-asset:0">');
        expect(html).toContain('data="exe-preview-asset:1"');
        expect(html).toContain('data-magnifysrc="exe-preview-asset:1" data-model-src="exe-preview-asset:2"');
        expect(html).toContain('<iframe src="content/resources/page.pdf">');
        expect(html).toContain('<a href="content/resources/card.html">');
        expect(Array.from(assets.values(), item => item.child?.().html || item.blob.type)).toEqual(['<p>card</p>', 'image/svg+xml', 'model/gltf-binary']);
    });

    it('resolves a nested site page only inside its directory', () => {
        const assets = new Map();
        const files = {
            'site/index.html': '<p>Home</p>',
            'site/pages/b.html': '<link rel="stylesheet" href="../styles.css">',
            'site/styles.css': 'p{color:red}',
            'site2/index.html': 'other',
        };
        inlineResources('<iframe src="site/index.html"></iframe>', files, assets);
        const { child } = assets.get('site/index.html');
        expect(child().html).toContain('Home');
        expect(child('site/pages/b.html').html).toContain('p{color:red}');
        for (const path of ['site2/index.html', 'site/unknown.html', 'site/styles.css', {}, null]) {
            expect(child(path)).toBeUndefined();
        }
    });

    it('resolves CSS in style blocks and either attribute quote relative to the HTML page', () => {
        const files = { 'site/icon.svg': '<svg/>' };
        const html = `<style media="all">.a{background:url(../icon.svg)}</style>
            <b style='background:url("../icon.svg")'></b><i style="background:url('../icon.svg')"></i>`;
        const assets = new Map();
        const result = inlineResources(html, files, assets, 'site/sub/index.html');
        expect(result).toContain('<style media="all">.a{background:url("exe-preview-asset:0")}</style>');
        expect(result).toContain(`<b style='background:url("exe-preview-asset:0")'></b>`);
        expect(result).toContain(`<i style="background:url('exe-preview-asset:0')"></i>`);
        expect(assets.size).toBe(1);
    });

    it('resolves literal fetch and import calls, leaving computed and unknown references alone', () => {
        const files = { 'data.json': '{}', 'html/item.mjs': 'export default 1;' };
        const html = `<script>fetch('../data.json', {}); import("./item.mjs"); fetch(name); import('./missing.js')</script>`;
        const result = inlineResources(html, files, new Map(), 'html/page.html');
        expect(result).toBe(`<script>fetch('exe-preview-asset:0', {}); import("exe-preview-asset:1"); fetch(name); import('./missing.js')</script>`);
    });

    it('uses packaged icons in game templates without changing theme scripts or computed names', () => {
        const assets = new Map();
        const script = '<img src="${path}hint.png"><img src="${data.idevicePath}hint.png">' +
            '`${idevicePath}missing.svg` `${path}${name}.png` `${other}hint.png`';
        const files = {
            'idevices/game/game.js': script,
            'idevices/game/hint.png': new Uint8Array([1]),
            'theme/init.js': script,
            'theme/hint.png': new Uint8Array([2]),
        };
        const html = '<script src="../idevices/game/game.js"></script><script src="../theme/init.js"></script>';
        const result = inlineResources(html, files, assets, 'html/page.html');
        expect(result).toContain('<img src="exe-preview-asset:0"><img src="exe-preview-asset:0">');
        expect(result).toContain('`${idevicePath}missing.svg` `${path}${name}.png` `${other}hint.png`');
        expect(result).toContain(script);
        expect(assets.get(files['idevices/game/hint.png']).blob.type).toBe('image/png');
        expect(assets.size).toBe(1);
    });

    it('keeps module scripts and resolves imports from the same package directory', () => {
        const assets = new Map();
        const files = {
            'idevices/model/controller.js': "import { x } from './lib.js'; export {x} from './missing.js';",
            'idevices/model/lib.js': 'export const x = 1;',
        };
        const html = inlineResources('<script type="module" src="../idevices/model/controller.js"></script>', files, assets);
        expect(html).toContain('<script type="module">');
        expect(html).toContain("from 'exe-preview-asset:0'");
        expect(html).toContain("from './missing.js'");
        expect(assets.get(files['idevices/model/lib.js']).blob.type).toBe('text/javascript');
    });

    it('reuses native images and restores the image type for untyped imports', () => {
        const assets = new Map();
        const png = new Blob(['image'], { type: 'image/png' });
        const jpeg = new Blob(['photo'], { type: 'application/octet-stream' });
        inlineResources('<img src="picture.png"><img src="photo.jpg">', { 'picture.png': png, 'photo.jpg': jpeg }, assets);
        expect(assets.get(png).blob).toBe(png);
        expect(assets.get(jpeg).blob.type).toBe('image/jpeg');
        expect(assets.get(jpeg).blob.size).toBe(jpeg.size);
    });

    it('reuses the original object for repeated audio and video references', () => {
        const assets = new Map();
        const clip = new Blob(['media'], { type: 'video/mp4' });
        const html = inlineResources('<video src="a.mp4"><source src="a.mp4"></video>', { 'a.mp4': clip }, assets);
        expect(html.match(/exe-preview-asset:0/g)).toHaveLength(2);
        expect(assets.get(clip).blob).toBe(clip);
        expect(assets.size).toBe(1);
    });

    it('resolves unquoted media and spaced assignments without changing attribute text', () => {
        const files = { 'clip.mp4': new Uint8Array(4), 'cover.png': new Uint8Array(1) };
        const html = inlineResources(
            '<video title="Use src=clip.mp4 here" src=clip.mp4 poster = cover.png>' +
            "<source src = 'clip.mp4'><track src=missing.vtt></video>",
            files, new Map(),
        );
        expect(html).toBe(
            '<video title="Use src=clip.mp4 here" src="exe-preview-asset:0#/clip.mp4" poster = "exe-preview-asset:1">' +
            "<source src = 'exe-preview-asset:0#/clip.mp4'><track src=missing.vtt></video>",
        );
    });

    it('passes referenced media once per page without embedding binary data in the markup', () => {
        const assets = new Map();
        const files = {
            'clip.mp4': new Uint8Array([0, 0, 0, 24]),
            'unused.mp4': new Uint8Array(10),
            'tone.wav': new Uint8Array(100),
        };
        const html = inlineResources(
            '<video src="clip.mp4"><source src="clip.mp4"></video><audio src="tone.wav"></audio>', files, assets,
        );
        expect(html.match(/exe-preview-asset:0/g)).toHaveLength(2);
        expect(html).toContain('exe-preview-asset:1');
        expect(assets.size).toBe(2);
        expect(assets.get(files['clip.mp4']).blob.type).toBe('video/mp4');
        expect(assets.get(files['tone.wav']).blob.size).toBe(100);
        expect(html).not.toContain('base64');
    });

    it('keeps the file name after the address of audio, video and subtitles, where page scripts read it', () => {
        const assets = new Map();
        const files = {
            'content/resources/clip.mp4': new Blob(['video'], { type: 'video/mp4' }),
            "content/resources/it's a #1 tone.mp3": new Blob(['audio'], { type: 'audio/mpeg' }),
            'content/resources/clip.srt': new Uint8Array([1]),
            'content/resources/scene.png': new Uint8Array([2]),
            'old.ogv': new Uint8Array([3]),
        };
        const html = inlineResources(
            '<a rel="lightbox" href="content/resources/clip.mp4?v=1#t=2">Video</a>' +
            '<a href="content/resources/it&#39;s%20a%20%231%20tone.mp3">Audio</a>' +
            '<a href="content/resources/scene.png">Image</a>' +
            '<video src="content/resources/clip.mp4" poster="content/resources/scene.png">' +
            "<source src=\"old.ogv\"><TRACK src='content/resources/clip.srt'></video>",
            files, assets,
        );
        // The name follows a slash, so the last segment of the address is the file name.
        expect(html).toBe(
            '<a rel="lightbox" href="exe-preview-asset:0#/clip.mp4">Video</a>' +
            '<a href="exe-preview-asset:1#/it%27s%20a%20%231%20tone.mp3">Audio</a>' +
            '<a href="exe-preview-asset:2">Image</a>' +
            '<video src="exe-preview-asset:0#/clip.mp4" poster="exe-preview-asset:2">' +
            "<source src=\"exe-preview-asset:3#/old.ogv\"><TRACK src='exe-preview-asset:4#/clip.srt'></video>",
        );
    });
});

it('renders a page with a very large value in any attribute, as an embedded video leaves one', () => {
    const big = 'data:x;base64,' + 'A'.repeat(12_000_000);
    const pages = [
        `<iframe src="${big}"></iframe>`,
        `<link rel="stylesheet" href="${big}">`,
        `<script src="${big}"></script>`,
        `<script>fetch("${big}")</script>`,
        `<video src="${big}"></video>`,
        `<style>a{background:url("${big}")}</style>`,
        `<embed src="${big}">`,
        `<img data-src="content/resources/${big}">`,
        `<p data-json="&quot;content/resources/${big}&quot;"></p>`,
    ];
    for (const page of pages) {
        const html = replacePdfEmbedsWithLinks(inlineResources(page, {}, new Map()), {}, 'index.html', 'Open');
        expect(html === page, page.slice(0, 40)).toBe(true);
    }
});

it('does not read past the end of an attribute to complete a reference', () => {
    const files = { 'a.js': 'A()', 'b.js': 'B()' };
    const html = '<script src="a.js">x < y</script><p title="b.js"></p><script src="b.js"></script>';
    expect(inlineResources(html, files, new Map())).toBe(
        '<script src="a.js">x < y</script><p title="b.js"></p><script>/* b.js */\nB()</script>',
    );
});

describe('PDF links', () => {
    it('does not open a file from a malformed escape', () => {
        const files = { 'content/doc%E0.pdf': new Uint8Array([0x25]) };
        const html = replacePdfEmbedsWithLinks('<embed src="content/doc%E0.pdf">', files, 'index.html', 'Open');
        expect(html).toBe('<embed src="content/doc%E0.pdf">');
    });

    it('escapes the label, original href and decoded file name', () => {
        const files = { 'data/A&B<1>.pdf': new Uint8Array([37]) };
        const html = '<iframe src="../data/A%26B%3C1%3E.pdf?one=1&two=2#page=3"></iframe>';
        const link = replacePdfEmbedsWithLinks(html, files, 'html/page.html', 'See <PDF>');
        expect(link).toContain('href="../data/A%26B%3C1%3E.pdf?one=1&amp;two=2#page=3"');
        expect(link).toContain('See &lt;PDF&gt;: A&amp;B&lt;1&gt;.pdf');
    });
});

it('indexes known image directories, with one handle per native object and independent page maps', () => {
    const logo = new Blob(['logo'], { type: 'image/png' });
    const files = {
        'theme/logo.png': logo,
        'content/resources/á.PNG': logo,
        'content/resources/movie.mp4': new Blob(['film']),
        'other/unused.jpg': new Uint8Array([1]),
        'theme/x.constructor': 'ignored',
    };
    const { assets, images } = collectImages(files);
    expect(images).toEqual([['theme/logo.png', 0], ['content/resources/á.PNG', 0]]);
    expect(assets.get(logo).blob).toBe(logo);
    const page = new Map(assets);
    const html = inlineResources('<video poster="theme/logo.png" src="content/resources/movie.mp4"></video>', files, page);
    expect(html).toContain('poster="exe-preview-asset:0" src="exe-preview-asset:1#/movie.mp4"');
    expect(page.size).toBe(2);
    expect(assets.size).toBe(1);
});
