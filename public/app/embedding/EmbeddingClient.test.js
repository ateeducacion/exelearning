import { EmbeddingClient, StaticEditorFrame, isEditorMessage, normalizeBytes } from './EmbeddingClient.js';

const origin = window.location.origin;
let editor;
let source;
let post;

function receive(data, sender = source, from = origin) {
    window.dispatchEvent(new MessageEvent('message', { source: sender, origin: from, data }));
}

async function start(capabilities = ['CONFIRM_SAVE'], imported = true) {
    const ready = editor.ready('DOCUMENT_LOADED');
    receive({ type: 'EXELEARNING_READY', capabilities });
    receive({ type: 'DOCUMENT_LOADED', projectImported: imported });
    await ready;
}

function sent() {
    return post.mock.lastCall[0];
}

async function save() {
    const pending = editor.requestSave();
    const { requestId } = sent();
    receive({ type: 'SAVE_FILE', requestId, bytes: new Uint8Array([5, 6]), filename: 'lesson.elpx' });
    return pending;
}

beforeEach(() => {
    vi.useFakeTimers();
    source = window;
    post = vi.spyOn(source, 'postMessage').mockImplementation(() => {});
    editor = new EmbeddingClient({ contentWindow: source });
});

afterEach(() => {
    editor.destroy();
    expect(vi.getTimerCount()).toBe(0);
    vi.restoreAllMocks();
    vi.useRealTimers();
});

it('only delivers messages from the active editor at this origin', () => {
    const handler = vi.fn();
    const off = editor.onMessage(handler);
    const message = { type: 'REQUEST_SAVE' };
    receive(message, null);
    receive(message, {}, origin);
    receive(message, source, 'null');
    receive(null);
    receive({ type: 1 });
    receive(message);
    off();
    receive(message);
    expect(handler).toHaveBeenCalledExactlyOnceWith(message);
    expect(isEditorMessage('REQUEST_SAVE')).toBe(false);
});

it('uses only the configured editor origin and frame for requests and replies', async () => {
    editor.destroy();
    const editorOrigin = 'https://editor.school.test:8443';
    editor = new EmbeddingClient({ contentWindow: source }, { editorOrigin });
    const ready = editor.ready();
    receive({ type: 'EXELEARNING_READY' }, source, editorOrigin);
    await ready;
    const file = { bytes: new ArrayBuffer(4), filename: 'lesson.elpx' };
    const opening = editor.openFile(file);
    const { requestId } = sent();
    expect(post).toHaveBeenLastCalledWith({ type: 'OPEN_FILE', requestId, data: file }, editorOrigin, [file.bytes]);
    const success = { type: 'OPEN_FILE_SUCCESS', requestId };
    receive(success);
    receive(success, {}, editorOrigin);
    receive(success, source, 'null');
    receive({ type: 'OPEN_FILE_ERROR', requestId, error: 'Import cancelled' }, source, editorOrigin);
    await expect(opening).rejects.toThrow('Import cancelled');
    await expect(editor.requestSave()).rejects.toThrow('not ready');
});

it.each(['*', 'null', '', 'file:///editor', 'https://school.test/editor', 'https://user@school.test', null])(
    'rejects invalid editor origin %s before listening',
    editorOrigin => {
        expect(() => new EmbeddingClient({ contentWindow: source }, { editorOrigin })).toThrow();
    },
);

it('boots the installed static editor with its own base and exact trusted origin before its scripts', async () => {
    const host = document.createElement('div');
    const origin = 'https://school.test';
    vi.stubGlobal('location', new URL(origin));
    vi.spyOn(document, 'baseURI', 'get').mockReturnValue(origin + '/app/');
    const frame = new StaticEditorFrame(host);
    const fetch = vi.fn().mockResolvedValueOnce(new Response('', { status: 404 })).mockResolvedValueOnce(
        new Response('<head><base href="/old/"><script>window.version = 1;</script></head><body></body>'),
    );
    vi.stubGlobal('fetch', fetch);
    try {
        await expect(frame.load('https://other.invalid/editor/')).rejects.toThrow('local editor');
        expect(fetch).not.toHaveBeenCalled();
        await expect(frame.load('/missing/')).rejects.toThrow('not installed');
        vi.spyOn(frame, 'ready').mockResolvedValue({});
        const configure = vi.spyOn(frame, 'configure').mockImplementation(() => {});
        await frame.load('/site/editor/index.html', 'es</script>');
        const html = frame.iframe.srcdoc;
        expect(html).toContain(`<base href="${origin}/site/editor/">`);
        expect(html).toContain('"basePath":"/site/editor"');
        expect(html).toContain(`"trustedOrigins":["${origin}"]`);
        expect(html).not.toContain('es</script>');
        expect(html.indexOf('__EXE_EMBEDDING_CONFIG__')).toBeLessThan(html.indexOf('window.version'));
        expect(configure).toHaveBeenCalledWith({ hideUI: { fileMenu: true, saveButton: true, userMenu: true } });
        expect(fetch).toHaveBeenCalledWith(`${origin}/site/editor/index.html`, { cache: 'no-cache', redirect: 'error' });
    } finally {
        frame.destroy();
        expect(host.childElementCount).toBe(0);
        host.remove();
        vi.unstubAllGlobals();
    }
});

it('waits for the requested import, even if a blank document reports ready first', async () => {
    await expect(editor.openFile({})).rejects.toThrow('not ready');
    const ready = editor.ready();
    receive({ type: 'EXELEARNING_READY' });
    await ready;
    editor.configure({ hideUI: { saveButton: true } });
    expect(sent()).toMatchObject({ type: 'CONFIGURE', data: { hideUI: { saveButton: true } } });
    const file = { bytes: new ArrayBuffer(8), filename: 'a.elpx' };
    const opening = editor.openFile(file);
    const { requestId } = sent();
    expect(post).toHaveBeenLastCalledWith({ type: 'OPEN_FILE', requestId, data: file }, origin, [file.bytes]);
    receive({ type: 'DOCUMENT_LOADED', projectImported: true });
    receive({ type: 'OPEN_FILE_SUCCESS', requestId: 'stale' });
    await expect(editor.requestSave()).rejects.toThrow('not ready');
    receive({ type: 'OPEN_FILE_SUCCESS', requestId });
    await opening;
    expect((await save()).filename).toBe('lesson.elpx');
});

it('only enables creation for an explicitly blank document and forgets it on reload', async () => {
    const blank = () => editor.ready('DOCUMENT_LOADED', { allowBlank: true });
    const old = blank();
    receive({ type: 'DOCUMENT_LOADED' });
    await old;
    await expect(editor.requestSave()).rejects.toThrow('not ready');
    const ready = blank();
    receive({ type: 'DOCUMENT_LOADED', projectImported: false });
    await ready;
    expect((await save()).filename).toBe('lesson.elpx');
    receive({ type: 'EXELEARNING_READY' });
    await expect(editor.requestSave()).rejects.toThrow('not ready');
});

it('never saves a failed or blank initial import', async () => {
    const ready = editor.ready('DOCUMENT_LOADED');
    receive({ type: 'DOCUMENT_LOAD_ERROR', error: 'Import cancelled' });
    await expect(ready).rejects.toThrow('Import cancelled');
    await start([], false);
    await expect(editor.requestSave()).rejects.toThrow('not ready');
    const opening = editor.openFile({ bytes: new ArrayBuffer(4), filename: 'bad.elpx' });
    receive({ type: 'OPEN_FILE_ERROR', requestId: sent().requestId });
    await expect(opening).rejects.toThrow('OPEN_FILE_ERROR');
    await expect(editor.requestSave()).rejects.toThrow('not ready');
});

it('exports only the imported document and validates the reply without confirming a save', async () => {
    await expect(editor.requestExport('html5')).rejects.toThrow('not ready');
    await start();
    const result = editor.requestExport('html5', 'course.zip');
    const { requestId } = sent();
    expect(sent()).toEqual({ type: 'REQUEST_EXPORT', requestId, data: { format: 'html5', filename: 'course.zip' } });
    receive({ type: 'EXPORT_FILE', requestId: 'stale', bytes: new Uint8Array([0]) });
    receive({ type: 'EXPORT_FILE', requestId, bytes: new Uint8Array([1, 2]), mimeType: 'application/zip' });
    expect(await result).toEqual({ bytes: new Uint8Array([1, 2]).buffer, filename: 'course.zip', mimeType: 'application/zip' });
    expect(post).toHaveBeenCalledOnce();
    for (const [reply, expected] of [
        [{ bytes: new ArrayBuffer(0) }, 'empty package'],
        [{ bytes: 'invalid' }, 'without binary'],
        [{ format: 'elpx' }, 'Unexpected export format'],
        [{ type: 'REQUEST_EXPORT_ERROR', error: 'failed' }, 'failed'],
    ]) {
        const exportFile = editor.requestExport('html5');
        receive({ type: 'EXPORT_FILE', requestId: sent().requestId, ...reply });
        await expect(exportFile).rejects.toThrow(expected);
    }
});

it('bounds exports and invalidates the imported project on a load error', async () => {
    editor.destroy();
    editor = new EmbeddingClient({ contentWindow: source }, { timeoutMs: 120000 });
    await start();
    const exportFile = editor.requestExport('elpx');
    vi.advanceTimersByTime(120000);
    await expect(exportFile).rejects.toThrow('Timed out');
    const retry = editor.requestExport('elpx');
    receive({ type: 'DOCUMENT_LOAD_ERROR', error: 'import failed' });
    await expect(retry).rejects.toThrow('not ready');
    await expect(editor.requestSave()).rejects.toThrow('not ready');
});

it('acknowledges storage once and checks the state of the saved revision', async () => {
    await start();
    const project = await save();
    const { requestId } = sent();
    expect(sent()).toMatchObject({ type: 'REQUEST_SAVE', data: { confirmSave: true } });
    expect(new Uint8Array(project.bytes)).toEqual(new Uint8Array([5, 6]));
    expect(post).toHaveBeenCalledTimes(1);
    const confirmed = project.confirm();
    expect(sent()).toEqual({ type: 'CONFIRM_SAVE', requestId });
    receive({ type: 'STATE', requestId: 'other', isDirty: true });
    receive({ type: 'STATE', requestId, isDirty: false });
    expect(await confirmed).toBe(true);
    expect(await project.confirm()).toBe(false);
    expect(post).toHaveBeenCalledTimes(2);
    const dirty = (await save()).confirm();
    receive({ type: 'STATE', requestId: sent().requestId, isDirty: true });
    expect(await dirty).toBe(false);
});

it('preserves subsequent edits and ignores superseded saves with an older editor', async () => {
    await start([]);
    const previous = await save();
    expect(sent().data.confirmSave).toBe(false);
    const stored = await save();
    expect(await previous.confirm()).toBe(false);
    receive({ type: 'EXELEARNING_EVENT', event: 'PROJECT_DIRTY' });
    expect(await stored.confirm()).toBe(false);
    expect(await (await save()).confirm()).toBe(true);
    expect(post).toHaveBeenCalledTimes(3);
});

it('invalidates pending work when the frame starts a different editor', async () => {
    await start();
    const pending = editor.requestSave();
    const { requestId } = sent();
    receive({ type: 'EXELEARNING_READY' });
    receive({ type: 'SAVE_FILE', requestId, bytes: new ArrayBuffer(8) });
    await expect(pending).rejects.toThrow('not ready');
    await expect(editor.requestSave()).rejects.toThrow('not ready');
    await expect(editor.openFile({})).rejects.toThrow('not ready');
});

it('stops waiting for export, ignores late bytes and bounds the separate confirmation', async () => {
    await start();
    const first = editor.requestSave();
    const stale = sent().requestId;
    await expect(editor.requestSave()).rejects.toThrow('not ready');
    vi.advanceTimersByTime(60000);
    await expect(first).rejects.toThrow('Timed out');
    const retry = editor.requestSave();
    receive({ type: 'SAVE_FILE', requestId: stale, bytes: new ArrayBuffer(4) });
    receive({ type: 'SAVE_FILE', requestId: sent().requestId, bytes: new ArrayBuffer(8) });
    const project = await retry;
    expect(project.bytes.byteLength).toBe(8);
    vi.advanceTimersByTime(120000);
    const stored = project.confirm();
    vi.advanceTimersByTime(15000);
    await expect(stored).rejects.toThrow('Timed out');
});

it('releases listeners and timers even when the frame closes or postMessage fails', async () => {
    await start();
    post.mockImplementationOnce(() => { throw new Error('transfer failed'); });
    await expect(editor.requestSave()).rejects.toThrow('transfer failed');
    const handler = vi.fn();
    editor.onMessage(handler);
    const pending = editor.requestSave();
    editor.destroy();
    receive({ type: 'SAVE_FILE', requestId: sent().requestId });
    expect(handler).not.toHaveBeenCalled();
    await expect(pending).rejects.toThrow('closed');
    await expect(editor.ready()).rejects.toThrow('not ready');
});

it('reports missing frames in the host language', async () => {
    editor.destroy();
    editor = new EmbeddingClient({ contentWindow: null }, { frameMissing: 'Missing editor' });
    expect(() => editor.configure({})).toThrow('Missing editor');
    const waiting = editor.ready();
    vi.advanceTimersByTime(30000);
    await expect(waiting).rejects.toThrow('EXELEARNING_READY');
});

it('rejects missing and empty output and copies only a view’s visible bytes', () => {
    const bytes = new Uint8Array([1, 2, 3]);
    expect(normalizeBytes(bytes.buffer)).toBe(bytes.buffer);
    expect(new Uint8Array(normalizeBytes(bytes.subarray(1)))).toEqual(new Uint8Array([2, 3]));
    expect(() => normalizeBytes(new ArrayBuffer(0))).toThrow('empty');
    expect(() => normalizeBytes(null, 'Missing bytes')).toThrow('Missing bytes');
});
