/**
 * Which renderer frames may call the main process.
 *
 * Only the editor entry point in its own main frame holds the desktop bridge.
 * The detached viewer also has an app: URL and must never be treated as an editor.
 *
 * Pure module: no Electron import, so it is unit-tested with plain objects.
 */

const DEFAULT_TRUSTED_ORIGINS = Object.freeze(['app://localhost']);

function isEditorUrl(value, trustedOrigins = DEFAULT_TRUSTED_ORIGINS) {
    try {
        // URL.origin is "null" for custom schemes in Node.
        const url = new URL(value);
        return !url.username && !url.password && trustedOrigins.includes(`${url.protocol}//${url.host}`) &&
            (url.protocol !== 'app:' || url.pathname === '/' || url.pathname === '/index.html');
    } catch {
        return false;
    }
}

function isTrustedSender(event, { trustedOrigins } = {}) {
    const frame = event?.senderFrame;
    return !!frame && frame === event.sender?.mainFrame && isEditorUrl(frame.url, trustedOrigins);
}

/**
 * Wrap `ipcMain` so every registered handler checks the sender first.
 *
 * `handle` rejects the invocation (the renderer's promise rejects); `on` drops the message.
 * The returned object has the same `handle`/`on` shape, so modules that take `ipcMain` as a
 * parameter can be handed the guarded one unchanged.
 *
 * @param {{ handle: Function, on: Function }} ipcMain
 * @param {{ isTrusted?: (event: unknown) => boolean, log?: (message: string) => void }} [options]
 */
function guardIpcMain(ipcMain, { isTrusted = isTrustedSender, log = console.warn } = {}) {
    const refuse = (channel, event) => {
        const from = event?.senderFrame?.url ?? '(no frame)';
        log(`[ipc] Rejected "${channel}" from an untrusted frame: ${from}`);
    };
    return {
        handle(channel, listener) {
            ipcMain.handle(channel, (event, ...args) => {
                if (!isTrusted(event)) {
                    refuse(channel, event);
                    throw new Error(`IPC channel "${channel}" is not available to this frame`);
                }
                return listener(event, ...args);
            });
        },
        on(channel, listener) {
            ipcMain.on(channel, (event, ...args) => {
                if (!isTrusted(event)) {
                    refuse(channel, event);
                    return;
                }
                listener(event, ...args);
            });
        },
        /**
         * Like `ipcMain.once`, but an untrusted message does not consume the registration:
         * the one trusted reply the caller is waiting for still arrives.
         */
        once(channel, listener) {
            const wrapped = (event, ...args) => {
                if (!isTrusted(event)) {
                    refuse(channel, event);
                    return;
                }
                ipcMain.removeListener(channel, wrapped);
                listener(event, ...args);
            };
            ipcMain.on(channel, wrapped);
        },
    };
}

module.exports = { DEFAULT_TRUSTED_ORIGINS, isEditorUrl, isTrustedSender, guardIpcMain };
