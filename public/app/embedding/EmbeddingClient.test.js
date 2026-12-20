import { EmbeddingClient, isEditorMessage, normalizeBytes } from './EmbeddingClient.js';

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
