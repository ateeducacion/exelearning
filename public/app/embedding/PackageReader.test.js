import { Zip, ZipDeflate, ZipPassThrough, zipSync } from 'fflate';
import { MEDIA_MIME_TYPES } from '../../../src/shared/utils/media-helpers.ts';
import { DEFAULT_LIMITS, PREVIEW_SANDBOX, mountPackage, inspectPackage, readPackage, readPackageResponse, renderPackage, ZipReadError } from './PackageReader.js';

const encode = value => new TextEncoder().encode(value);
const zip = files => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, encode(v)]))).slice().buffer;

it('recognizes a web export before offering to migrate older projects', () => {
    const entries = new Map([['index.htm', true], ['contentv3.xml', true], ['index.html', true]]);
    expect(inspectPackage(entries, 'file.ELP')).toEqual({ indexEntry: 'index.html', legacy: false });
    entries.delete('index.html');
    expect(inspectPackage(entries).indexEntry).toBe('index.htm');
    entries.delete('index.htm');
    expect(inspectPackage(entries)).toEqual({ indexEntry: null, legacy: true });
    expect(inspectPackage(new Map(), 'file.ELP').legacy).toBe(true);
    expect(inspectPackage(new Map([['dir/contentv3.xml', 1]]))).toEqual({ indexEntry: null, legacy: false });
});

it('reads just the selected entry while validating the full directory', async () => {
    const bytes = zip({ 'screenshot.png': 'image', 'other.txt': 'x'.repeat(10000), 'video.mp4': 'movie' });
    for (const archive of [bytes, new Blob([bytes])]) {
        const { entries, totalUncompressedBytes } = await readPackage(archive, undefined, 'screenshot.png');
        expect(entries).toEqual(new Map([['screenshot.png', encode('image')]]));
        expect(totalUncompressedBytes).toBe(10010);
        expect((await readPackage(archive, undefined, 'missing.png')).entries.size).toBe(0);
        await expect(readPackage(archive, { ...DEFAULT_LIMITS, maxEntries: 1 }, 'screenshot.png'))
            .rejects.toMatchObject({ code: 'TOO_MANY_ENTRIES' });
    }
    const duplicate = zip({ first: '', './first': '', 'screenshot.png': 'image' });
    await expect(readPackage(duplicate, undefined, 'screenshot.png')).rejects.toMatchObject({ code: 'UNSAFE_ENTRY' });
});

describe('bounded downloads', () => {
    const limits = { maxCompressedBytes: 4 };
    const limitError = { code: 'PACKAGE_TOO_LARGE', key: 'error.packageTooLarge' };

    it('cancels a known oversized response and bounds unknown or misleading sizes', async () => {
        const cancel = vi.fn();
        const large = new Response(new ReadableStream({ cancel }), { headers: { 'Content-Length': '5' } });
        await expect(readPackageResponse(large, null, limits)).rejects.toMatchObject(limitError);
        expect(cancel).toHaveBeenCalledOnce();
        for (const headers of [{}, { 'Content-Length': '1' }, { 'Content-Encoding': 'gzip' }]) {
            await expect(readPackageResponse(new Response('12345', { headers }), null, limits)).rejects.toMatchObject(limitError);
        }
    });

    it('reports the decoded size, preserves the file type and propagates transport errors', async () => {
        const progress = vi.fn();
        for (const [headers, total] of [[{ 'Content-Length': '4' }, 4], [{ 'Content-Length': '60', 'Content-Encoding': 'gzip' }, 0]]) {
            const response = new Response('1234', { headers: { ...headers, 'Content-Type': 'application/zip' } });
            const blob = await readPackageResponse(response, progress, limits);
            expect(await blob.text()).toBe('1234');
            expect(blob.type).toBe('application/zip');
            expect(progress).toHaveBeenLastCalledWith(4, total);
        }
        const broken = new Response(new ReadableStream({ start(c) { c.error(new Error('offline')); } }));
        await expect(readPackageResponse(broken)).rejects.toThrow('offline');
        expect((await readPackageResponse(new Response(null))).size).toBe(0);
        await expect(readPackageResponse({ headers: new Headers(), blob: () => new Blob(['12345']) }, null, limits))
            .rejects.toMatchObject(limitError);
    });
});

it('keeps normalized entries binary and checks compressed, expanded and entry limits', async () => {
    const bytes = zip({ 'book/': '', './book\\index.html': 'one', 'html/../next.html': 'two' });
    const limits = { maxCompressedBytes: bytes.byteLength, maxUncompressedBytes: 6, maxEntries: 2 };
    const result = await readPackage(bytes, limits);
    expect(result.entries).toEqual(new Map([['book/index.html', encode('one')], ['next.html', encode('two')]]));
    expect(result.totalUncompressedBytes).toBe(6);
    for (const [limit, key] of [
        ['maxEntries', 'error.tooManyEntries'],
        ['maxUncompressedBytes', 'error.decompressedTooLarge'],
        ['maxCompressedBytes', 'error.packageTooLarge'],
    ]) {
        await expect(readPackage(bytes, { ...limits, [limit]: limits[limit] - 1 })).rejects.toMatchObject({ key });
    }
    expect(DEFAULT_LIMITS).toMatchObject({ maxEntries: 5000, maxCompressedBytes: 250 * 1024 * 1024 });
});

it('counts a stored entry by the bytes it takes, whatever size it declares', async () => {
    const bytes = zipSync({ 'a.bin': encode('12345678'), '../b': encode('') }, { level: 0 });
    const directory = new TextDecoder('latin1').decode(bytes).indexOf('PK\x01\x02');
    new DataView(bytes.buffer, bytes.byteOffset).setUint32(directory + 24, 0, true);
    // The unsafe name comes later, so this error shows that the first entry was refused before copying it.
    await expect(readPackage(bytes.slice().buffer, { ...DEFAULT_LIMITS, maxUncompressedBytes: 7 }))
        .rejects.toMatchObject({ code: 'PACKAGE_TOO_LARGE' });
});

it('reuses decoded media as typed blobs and preserves the original download', async () => {
    const bytes = zip({ 'clip.MP4': 'movie', 'audio/tone.wav': 'sound', 'captions.vtt': 'text' });
    const original = bytes.slice(0);
    const { entries, totalUncompressedBytes } = await readPackage(bytes);
    expect(totalUncompressedBytes).toBe(14);
    for (const [path, type, content] of [['clip.MP4', 'video/mp4', 'movie'], ['audio/tone.wav', 'audio/wav', 'sound']]) {
        const media = entries.get(path);
        expect(media).toBeInstanceOf(Blob);
        expect(media.type).toBe(type);
        expect(await media.text()).toBe(content);
    }
    expect(entries.get('captions.vtt')).toEqual(encode('text'));
    expect(new Uint8Array(bytes)).toEqual(new Uint8Array(original));
});

it('keeps extracted media usable after the host transfers its ZIP to the editor', async () => {
    const clip = encode('sound'.repeat(1000));
    const bytes = zipSync({ 'audio.wav': clip, 'video.mp4': [clip, { level: 0 }] }).slice().buffer;
    const { entries } = await readPackage(bytes);
    structuredClone(bytes, { transfer: [bytes] });
    expect(bytes.byteLength).toBe(0);
    for (const [path, type] of [['audio.wav', 'audio/wav'], ['video.mp4', 'video/mp4']]) {
        const media = entries.get(path);
        expect(media.type).toBe(type);
        expect(new Uint8Array(await media.arrayBuffer())).toEqual(clip);
    }
});

describe('an archive read from its File', () => {
    const noise = size => Uint8Array.from({ length: size }, (_, i) => (i * 7919) >> 3);
    /** Bytes taken out of the archive while `action` runs. */
    async function bytesRead(action) {
        const read = vi.spyOn(Blob.prototype, 'arrayBuffer');
        try {
            await action();
            return read.mock.contexts.reduce((sum, blob) => sum + blob.size, 0);
        } finally {
            read.mockRestore();
        }
    }
    const contents = async entries => Promise.all(Array.from(entries, async ([path, value]) =>
        [path, value.type, value instanceof Blob ? new Uint8Array(await value.arrayBuffer()) : value]));

    it('reads large binary entries and local media in bounded chunks', async () => {
        const chunk = 4 * 1024 * 1024;
        const data = new Uint8Array(chunk + 1);
        data.set([1, 2], chunk - 1);
        const archive = new File([zipSync({ 'clip.mp4': data, 'a.bin': data }, { level: 0 })], 'large.elpx');
        const read = Blob.prototype.arrayBuffer;
        const guard = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(function () {
            if (this.size > chunk) throw new DOMException('Oversized read', 'NotReadableError');
            return read.call(this);
        });
        try {
            const { entries } = await readPackage(archive);
            expect(entries.get('a.bin').slice(-2)).toEqual(new Uint8Array([1, 2]));
            const video = entries.get('clip.mp4');
            expect(video.type).toBe('video/mp4');
            expect(await video.slice(-2).text()).toBe('\x01\x02');
        } finally {
            guard.mockRestore();
        }
    });

    it('keeps all stored formats recognised by the exporter as media slices', async () => {
        const clip = noise(100_000);
        const files = Object.keys(MEDIA_MIME_TYPES).map(ext => 'clip.' + ext);
        const bytes = zipSync(Object.fromEntries(files.map(path => [path, [clip, { level: 0 }]])));
        const source = new Blob([bytes]);
        const read = await bytesRead(async () => {
            const { entries } = await readPackage(source);
            for (const path of files) {
                const value = entries.get(path);
                expect(value, path).toBeInstanceOf(Blob);
                expect(value.type).toMatch(/^(audio|video)\//);
                expect(value.size).toBe(clip.length);
            }
        });
        expect(read).toBeLessThan(70_000);
    });

    it('leaves stored audio and video in it, wherever they are', async () => {
        const clip = noise(200_000);
        const bytes = zipSync({
            'a.mp4': [clip, { level: 0 }], 'index.html': encode('<p>One</p>'), 'b.mp3': [clip, { level: 0 }],
            'c.webm': [clip, { level: 0 }], 'theme/logo.png': [encode('image'), { level: 0 }],
        });
        let entries;
        const read = await bytesRead(async () => ({ entries } = await readPackage(new Blob([bytes]))));
        // The last 64 KiB, where the directory is, and the two small files. Not the 600 kB of media.
        expect(read).toBeLessThan(70_000);
        expect(await contents(entries)).toEqual([
            ['a.mp4', 'video/mp4', clip], ['index.html', undefined, encode('<p>One</p>')], ['b.mp3', 'audio/mpeg', clip],
            ['c.webm', 'video/webm', clip], ['theme/logo.png', undefined, encode('image')],
        ]);
    });

    it('copies stored media out of a File, which can change after opening it', async () => {
        const clip = noise(200_000);
        const file = new File([zipSync({ 'a.mp4': [clip, { level: 0 }], 'b.mp4': clip, 'c.txt': clip })], 'course.elpx');
        const copy = vi.spyOn(Blob.prototype, 'stream');
        try {
            const { entries } = await readPackage(file);
            expect(copy.mock.contexts.map(blob => blob.size)).toEqual([clip.length]);
            expect(await contents(entries)).toEqual([['a.mp4', 'video/mp4', clip], ['b.mp4', 'video/mp4', clip], ['c.txt', undefined, clip]]);
        } finally {
            copy.mockRestore();
        }
    });

    it('gives the same entries as the whole archive, also with data descriptors, a comment and other alphabets', async () => {
        const chunks = [];
        const archive = new Zip((error, chunk) => chunks.push(chunk));
        const files = [
            [ZipDeflate, 'html/lección 1.html', '<p>Uno</p>'], [ZipPassThrough, "content/resources/it's ñandú 日本.mp4", 'movie'],
            [ZipDeflate, 'content/resources/tone.mp3', 'sound'], [ZipPassThrough, 'empty.txt', ''], [ZipPassThrough, 'empty.ogg', ''],
        ];
        for (const [Kind, name, text] of files) {
            const file = new Kind(name);
            archive.add(file);
            file.push(encode(text), true);
        }
        archive.end();
        const comment = 'A comment';
        const bytes = new Uint8Array(await new Blob([...chunks, comment]).arrayBuffer());
        new DataView(bytes.buffer).setUint16(bytes.length - comment.length - 2, comment.length, true);
        const [whole, parts] = [await readPackage(bytes.buffer), await readPackage(new Blob([bytes]))];
        expect(await contents(parts.entries)).toEqual(await contents(whole.entries));
        expect(parts.totalUncompressedBytes).toBe(whole.totalUncompressedBytes);
        expect(Array.from(parts.entries.keys())).toEqual(files.map(([, name]) => name));
    });

    it('finds the sizes and the position of a ZIP64 entry, also before the longest comment', async () => {
        const plain = zipSync({ 'clip.mp4': [encode('movie'), { level: 0 }] });
        const directory = plain.length - 22 - 46 - 'clip.mp4'.length;
        const header = plain.slice(directory, plain.length - 22);
        const extra = new DataView(new ArrayBuffer(28));
        extra.setUint16(0, 1, true);
        extra.setUint16(2, 24, true);
        [5, 5, 0].forEach((value, i) => extra.setBigUint64(4 + i * 8, BigInt(value), true));
        const entry = new DataView(header.buffer);
        [20, 24, 42].forEach(at => entry.setUint32(at, 0xffffffff, true));
        entry.setUint16(30, 28, true);
        const record = new DataView(new ArrayBuffer(56));
        record.setUint32(0, 0x06064b50, true);
        record.setUint32(32, 1, true);
        record.setBigUint64(48, BigInt(directory), true);
        const locator = new DataView(new ArrayBuffer(20));
        locator.setUint32(0, 0x07064b50, true);
        locator.setBigUint64(8, BigInt(directory + header.length + 28), true);
        const end = new DataView(plain.slice(-22).buffer);
        end.setUint16(8, 0xffff, true);
        end.setUint32(16, 0xffffffff, true);
        end.setUint16(20, 0xffff, true);
        const archive = new Blob([plain.slice(0, directory), header, extra, record, locator, end, new Uint8Array(0xffff)]);
        for (const input of [archive, await archive.arrayBuffer()]) {
            const { entries } = await readPackage(input);
            expect(await entries.get('clip.mp4').text()).toBe('movie');
        }
    });

    it('applies the same limits, before reading any entry', async () => {
        const bytes = zipSync({ 'a.mp4': [noise(9), { level: 0 }], 'b.html': encode('x'.repeat(5000)) });
        const limits = { maxCompressedBytes: bytes.length, maxUncompressedBytes: 5009, maxEntries: 2 };
        expect((await readPackage(new Blob([bytes]), limits)).totalUncompressedBytes).toBe(5009);
        for (const [limit, key] of [
            ['maxEntries', 'error.tooManyEntries'],
            ['maxUncompressedBytes', 'error.decompressedTooLarge'],
            ['maxCompressedBytes', 'error.packageTooLarge'],
        ]) {
            await expect(readPackage(new Blob([bytes]), { ...limits, [limit]: limits[limit] - 1 })).rejects.toMatchObject({ key });
        }
    });

    it('refuses what is not a whole archive', async () => {
        const bytes = zipSync({ 'a.mp4': [encode('movie'), { level: 0 }], 'b.html': encode('text') });
        const directory = new TextDecoder('latin1').decode(bytes).indexOf('PK\x01\x02');
        const patched = (at, value) => {
            const copy = bytes.slice();
            new DataView(copy.buffer).setUint16(directory + at, value, true);
            return copy;
        };
        // No directory, an unknown method, and a video longer than the archive.
        for (const broken of [bytes.slice(0, -1), patched(10, 99), patched(20, 60000)]) {
            for (const input of [new Blob([broken]), broken.slice().buffer]) {
                await expect(readPackage(input)).rejects.toMatchObject({ code: 'CORRUPT' });
            }
        }
        await expect(readPackage(new Blob(['not a zip']))).rejects.toMatchObject({ code: 'NOT_A_ZIP' });
    });

    it('refuses a directory whose last record goes past its end', async () => {
        const bytes = zipSync({ 'a.html': encode('one'), 'b.html': encode('two') });
        const last = new TextDecoder('latin1').decode(bytes).lastIndexOf('PK\x01\x02');
        // The length of its name and the length of its comment.
        for (const [at, value] of [[28, 'b.html'.length + 2], [32, 60000]]) {
            const broken = bytes.slice();
            new DataView(broken.buffer).setUint16(last + at, value, true);
            for (const input of [new Blob([broken]), broken.buffer]) {
                await expect(readPackage(input)).rejects.toMatchObject({ code: 'CORRUPT' });
            }
        }
    });

    it('reports a File that can no longer be read as any other failure', async () => {
        const file = new File([zip({ 'index.html': 'one' })], 'course.elpx');
        file.slice = () => ({ arrayBuffer: () => Promise.reject(new DOMException('Gone', 'NotReadableError')) });
        await expect(readPackage(file)).rejects.toMatchObject({ code: 'CORRUPT', cause: { name: 'NotReadableError' } });
    });
});

it('rejects invalid archives, paths and collisions with typed errors', async () => {
    await expect(readPackage(new ArrayBuffer(1))).rejects.toBeInstanceOf(ZipReadError);
    await expect(readPackage(encode('not a zip').buffer)).rejects.toMatchObject({ code: 'NOT_A_ZIP' });
    await expect(readPackage(new Uint8Array([80, 75, 3, 4]).buffer)).rejects.toMatchObject({ code: 'CORRUPT' });
    for (const name of ['../item', './__proto__', 'a\0b', '.', './index.html']) {
        await expect(readPackage(zip({ 'index.html': 'one', [name]: 'two' }))).rejects.toMatchObject({
            code: 'UNSAFE_ENTRY', params: { name },
        });
    }
});

describe('renderPackage', () => {
    const input = {
        indexEntry: 'index.html', filename: 'lesson.elpx', bytes: new ArrayBuffer(1),
        entries: new Map([
            ['index.html', encode('<p>Hello</p>')], ['html/next.html', encode('<p>Next</p>')],
            ['sheet.pdf', encode('PDF')], ['notes.txt', encode('hints')],
        ]),
    };
    const options = { child: '', root: '/editor/' };
    let frame;
    let dispose;
    let port;
    function send(href, overrides = {}) {
        if (overrides.data || !port?.onmessage) {
            port = { postMessage: vi.fn(), close: vi.fn() };
            const token = decodeURIComponent(frame.src).match(/\{ index, page \} : '([^']+)'/)?.[1];
            window.dispatchEvent(new MessageEvent('message', {
                source: frame.contentWindow, origin: 'null', data: token, ports: [port], ...overrides,
            }));
        }
        port.onmessage?.({ data: { href }, ports: [] });
    }

    beforeEach(() => {
        port = undefined;
        vi.useFakeTimers();
        vi.stubGlobal('exeExternalMediaHost', { deferProviderFrames: html => html });
        frame = document.body.appendChild(document.createElement('iframe'));
        frame.setAttribute('sandbox', PREVIEW_SANDBOX);
        frame.focus();
    });

    afterEach(() => {
        dispose?.();
        dispose = null;
        frame.remove();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it('mounts a dedicated frame and retires its page channel and player once', () => {
        const detach = vi.fn();
        const receive = vi.fn();
        const onPage = vi.fn(() => receive);
        window.exeExternalMediaHost.attach = vi.fn(() => ({ detach }));
        frame.removeAttribute('sandbox');
        dispose = mountPackage(frame, input, { ...options, onPage });
        expect(frame.getAttribute('sandbox')).toBe(PREVIEW_SANDBOX);
        send('#');
        expect(port.postMessage.mock.calls[0][0].listen).toBe(true);
        port.onmessage({ data: { message: 'one' }, ports: [] });
        port.onmessage({ data: { message: 'nested' }, ports: [{}] });
        expect(receive).toHaveBeenCalledExactlyOnceWith('one');
        dispose.navigate({ path: 'html/next.html' });
        expect(port.onmessage).toBeNull();
        send('?q=two#end');
        expect(frame.src).toContain('?q=two#end');
        expect(onPage).toHaveBeenCalledTimes(2);
        dispose();
        dispose();
        expect(detach).toHaveBeenCalledOnce();
        expect(frame.isConnected).toBe(false);
    });

    it('detaches and keeps the placeholder for a host error when the first page cannot open', () => {
        const detach = vi.fn();
        window.exeExternalMediaHost.attach = () => ({ detach });
        expect(() => mountPackage(frame, { ...input, indexEntry: 'absent.html' }, options)).toThrow('Missing course page');
        expect(detach).toHaveBeenCalledOnce();
        expect(frame.isConnected).toBe(true);
        expect(frame.hasAttribute('src')).toBe(false);
    });

    it('uses the editor sandbox and stops responding on teardown or mount failure', () => {
        frame.removeAttribute('sandbox');
        expect(() => renderPackage(frame, input, options)).toThrow('opaque sandbox');
        frame.setAttribute('sandbox', PREVIEW_SANDBOX);
        send('html/next.html');
        expect(frame.src).toBeFalsy();
        dispose = renderPackage(frame, input, options);
        const first = frame.src;
        expect(first).toMatch(/^data:text\/html/);
        send('html/next.html', { source: window });
        send('html/next.html', { origin: window.location.origin });
        send('html/next.html', { data: null });
        expect(frame.src).toBe(first);
        send('html/next.html');
        const next = frame.src;
        expect(next).not.toBe(first);
        dispose();
        send('../index.html');
        expect(frame.src).toBe(next);
    });

    it.each(['0', '1'])('hands logical navigation to the host without duplicating history (%s)', value => {
        const onNavigate = vi.fn();
        const initial = { path: input.indexEntry, search: '?exe-presentation=' + value };
        dispose = renderPackage(frame, input, { child: '', initial, onNavigate, teacher: true });
        const first = frame.src;
        expect(first).toContain('?exe-teacher=1&exe-presentation=' + value);
        send('html/NEXT.html?nav=1&q=two#section');
        const next = { path: 'html/next.html', search: '?nav=1&q=two', hash: '#section' };
        expect(onNavigate).toHaveBeenCalledWith(next);
        expect(frame.src).toBe(first);
        dispose.navigate(next);
        expect(frame.src).toContain('?exe-teacher=1&q=two&nav=1#section');
        dispose.navigate(initial);
        expect(onNavigate).toHaveBeenCalledTimes(1);
        expect(() => dispose.navigate({ path: 'notes.txt' })).toThrow('Missing course page');
        const last = frame.src;
        dispose();
        dispose.navigate(next);
        expect(frame.src).toBe(last);
    });

    /** The click listener of the script the page carries, run here in place of the frame. */
    function clicks() {
        dispose = renderPackage(frame, input, options);
        send('#');
        const listen = vi.spyOn(document, 'addEventListener').mockImplementation(() => {});
        new Function(port.postMessage.mock.calls[0][0].html.match(/<script>([^<]+)<\/script>$/)[1])();
        const [type, listener] = listen.mock.calls[0];
        expect(type).toBe('click');
        const navigate = vi.fn();
        vi.stubGlobal('__exeNavigate', navigate);
        return { listener, navigate };
    }

    it('takes a link to a packaged file that wants a new window, which the sandbox cannot open', () => {
        const { listener, navigate } = clicks();
        const links = document.createElement('p');
        links.innerHTML = '<a href="blob:null/a" target="_blank"><b>New window</b></a>' +
            '<a href="BLOB:null/b" target="_BLANK">New window</a><a href="blob:null/a">Here</a>' +
            '<a href="blob:null/a" target="_blank" download>Save</a>' +
            '<a href="#top">Top</a><a href="html/next.html">Next</a><a>None</a>';
        const taken = Array.from(links.children, link => {
            const event = { target: link.firstElementChild ?? link, defaultPrevented: false, preventDefault: vi.fn() };
            listener(event);
            return event.preventDefault.mock.calls.length;
        });
        expect(navigate.mock.calls).toEqual([['blob:null/a'], ['BLOB:null/b'], ['html/next.html']]);
        expect(taken).toEqual([1, 1, 0, 0, 0, 1, 0]);
    });

    it('follows a page link whose click a script of the page cancelled', () => {
        const { listener, navigate } = clicks();
        const links = document.createElement('p');
        // A theme closes its menu on a narrow screen by cancelling the click and assigning the location.
        links.innerHTML = '<a href="html/next.html">Page</a><a href="../index.htm?nav=false#top">Page</a>' +
            '<a href="resources/photo.png">Lightbox</a><a href="resources/guide.pdf">File</a>' +
            '<a href="https://example.org/a.html">Site</a><a href="//example.org/a.html">Site</a><a href="#top">Top</a>';
        for (const link of links.children) listener({ target: link, defaultPrevented: true, preventDefault: vi.fn() });
        expect(navigate.mock.calls).toEqual([['html/next.html'], ['../index.htm?nav=false#top']]);
    });

    it('follows a cancelled click only where it fell on the link itself, and a menu link with the menu closed', () => {
        const { listener, navigate } = clicks();
        // What the package carries, and what the theme that cancels the click would have gone to with it.
        vi.stubGlobal('$exeExport', { setUrlParam: (href, name, value) => `${href}?${name}=${value}` });
        const menu = document.createElement('nav');
        menu.id = 'siteNav';
        // A theme puts the button that unfolds a submenu inside the link of its page, and cancels its click.
        menu.innerHTML = '<a href="html/next.html">Page <button>More</button></a>';
        const cancelled = target => listener({ target, defaultPrevented: true, preventDefault: vi.fn() });
        cancelled(menu.querySelector('button'));
        expect(navigate).not.toHaveBeenCalled();
        cancelled(menu.querySelector('a'));
        expect(navigate.mock.calls).toEqual([['html/next.html?nav=false']]);
        // A package that has no such function is taken to the link's own address.
        vi.stubGlobal('$exeExport', undefined);
        cancelled(menu.querySelector('a'));
        expect(navigate.mock.calls[1]).toEqual(['html/next.html']);
    });

    it('reports unavailable attachments and never fabricates an original from expanded files', () => {
        vi.stubGlobal('navigator', { userActivation: { isActive: true } });
        const onMissing = vi.fn();
        const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        dispose = renderPackage(frame, { ...input, bytes: undefined }, { child: '', onMissing, openExternal: false });
        send('unknown.html');
        send(null, { data: { type: 'exe-download-elpx' } });
        expect(onMissing).toHaveBeenCalledTimes(2);
        expect(click).not.toHaveBeenCalled();
    });

    it('only delegates an original download after interaction inside this viewer', () => {
        const onDownload = vi.fn();
        const activation = { isActive: false };
        vi.stubGlobal('navigator', { userActivation: activation });
        dispose = renderPackage(frame, input, { ...options, onDownload });
        const request = () => send(null, { data: { type: 'exe-download-elpx' } });
        request();
        frame.blur();
        activation.isActive = true;
        request();
        expect(onDownload).not.toHaveBeenCalled();
        frame.focus();
        request();
        expect(onDownload).toHaveBeenCalledOnce();
    });

    it('requires activation for attachments, downloads and external links and releases object URLs', () => {
        const activation = { isActive: false };
        vi.stubGlobal('navigator', { userActivation: activation });
        const open = vi.spyOn(window, 'open').mockImplementation(() => null);
        const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:file');
        const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
        dispose = renderPackage(frame, input, options);
        send('sheet.pdf');
        send('https://example.org/');
        expect(open).not.toHaveBeenCalled();
        activation.isActive = true;
        send('missing.txt');
        send('sheet.pdf');
        vi.stubGlobal('URL', class extends URL { static parse = undefined; });
        send('https://example.org/');
        send('mailto:editor@example.org');
        send('tel:+34123456789');
        send('https://user@example.org/');
        send('https://[');
        expect(open.mock.calls).toEqual([
            ['blob:file', '_blank', 'noopener,noreferrer'], ['https://example.org/', '_blank', 'noopener,noreferrer'],
            ['mailto:editor@example.org', '_blank', 'noopener,noreferrer'], ['tel:+34123456789', '_blank', 'noopener,noreferrer'],
        ]);
        send('notes.txt');
        send(null, { data: { type: 'exe-download-elpx' } });
        expect(click.mock.instances.map(link => link.download)).toEqual(['notes.txt', 'lesson.elpx']);
        expect(create).toHaveBeenCalledTimes(3);
        dispose();
        vi.advanceTimersByTime(60000);
        expect(revoke).toHaveBeenCalledTimes(3);
    });
});
