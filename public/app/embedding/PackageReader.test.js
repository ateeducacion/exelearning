import { zipSync } from 'fflate';
import { DEFAULT_LIMITS, PREVIEW_SANDBOX, readPackage, renderPackage, ZipReadError } from './PackageReader.js';

const encode = value => new TextEncoder().encode(value);
const zip = files => zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, encode(v)]))).slice().buffer;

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
