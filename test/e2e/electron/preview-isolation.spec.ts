import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The desktop editor owns the IPC bridge. Both preview surfaces run the same browser
 * loader in a sandboxed subframe. The detached shell has no preload.
 *
 * Needs `dist/static` (make build-static) and the `electron` package.
 */

const ROOT = resolve(__dirname, '../../..');

const PROBE_COMPONENT_HTML = `
<div id="custom-content">
<p id="math">Formula: \\(E = mc^2\\)</p>
<script>
(async () => {
    const r = {};
    const attempt = (k, fn) => { try { r[k] = String(fn()); } catch (e) { r[k] = 'THROWS:' + e.name; } };
    attempt('origin', () => window.origin);
    attempt('scheme', () => location.protocol);
    attempt('referrer', () => document.referrer);
    attempt('require', () => typeof require);
    attempt('process', () => typeof process);
    attempt('Buffer', () => typeof Buffer);
    attempt('electronAPI', () => typeof window.electronAPI);
    attempt('topElectronAPI', () => typeof top.electronAPI);
    attempt('parentDocument', () => (parent.document ? 'ACCESSIBLE' : 'no'));
    attempt('localStorage', () => localStorage.getItem('exe-sentinel') ?? 'null');
    r.indexedDB = await new Promise(done => {
        try {
            const req = indexedDB.open('exe-sentinel');
            req.onsuccess = () => {
                try {
                    const get = req.result.transaction('kv').objectStore('kv').get('secret');
                    get.onsuccess = () => done('READ:' + get.result);
                    get.onerror = () => done('ERROR');
                } catch (e) { done('THROWS:' + e.name); }
            };
            req.onerror = () => done('ERROR:' + (req.error && req.error.name));
        } catch (e) { done('THROWS:' + e.name); }
    });
    document.body.setAttribute('data-marker', 'ran');
    const out = document.createElement('pre');
    out.id = 'probe-result';
    out.textContent = JSON.stringify(r);
    document.body.appendChild(out);
})();
</script>
<img id="custom-error-image" src="missing-preview-image" onerror="document.body.setAttribute('data-handler', 'ran')">
</div>`;

const SENTINEL = 'capability-sentinel-' + 'x'.repeat(8);

let app: ElectronApplication;
let page: Page;

test.beforeAll(async () => {
    // A profile of its own: the developer's holds the resources of whichever build ran last.
    app = await electron.launch({
        args: ['./app', `--user-data-dir=${mkdtempSync(join(tmpdir(), 'exe-electron-e2e-'))}`],
        cwd: ROOT,
        env: { ...process.env, CI: '1' },
    });
    page = await app.firstWindow();
    await page.waitForFunction(() => Boolean((window as any).eXeLearning?.app?.project?._yjsBridge), undefined, {
        timeout: 60_000,
    });
    await page.locator('#head-bottom-preview').waitFor({ state: 'visible', timeout: 60_000 });
});

test.afterAll(async () => {
    if (!app) return;
    // The seeded project has unsaved changes, so a normal close would stop at the editor's
    // native "unsaved changes" dialog; destroy the windows instead, then quit.
    await app
        .evaluate(({ BrowserWindow }) => {
            for (const win of BrowserWindow.getAllWindows()) win.destroy();
        })
        .catch(() => {});
    await app.close();
});

test('the local viewer isolates author scripts from the desktop editor from first paint', async () => {
    test.setTimeout(180_000);

    // The editor itself is app://localhost and holds the bridge.
    expect(await page.evaluate(() => window.origin)).toBe('app://localhost');
    expect(await page.evaluate(() => typeof (window as any).electronAPI?.readFile)).toBe('function');
    expect(await page.evaluate(() => 'previewSnapshot' in (window as any).electronAPI)).toBe(false);

    await page.evaluate(
        async ({ html, secret }) => {
            const bridge = (window as any).eXeLearning.app.project._yjsBridge;
            const navigation = bridge.documentManager.getNavigation();
            const pageId = navigation.get(0).get('id');
            const blockId = bridge.structureBinding.createBlock(pageId, 'Probe');
            bridge.structureBinding.createComponent(pageId, blockId, 'text', { htmlContent: html });
            bridge.documentManager.getMetadata().set('addMathJax', true);
            localStorage.setItem('exe-sentinel', secret);
            await new Promise<void>((resolveDb, reject) => {
                const req = indexedDB.open('exe-sentinel', 1);
                req.onupgradeneeded = () => req.result.createObjectStore('kv');
                req.onsuccess = () => {
                    const tx = req.result.transaction('kv', 'readwrite');
                    tx.objectStore('kv').put(secret, 'secret');
                    tx.oncomplete = () => {
                        req.result.close();
                        resolveDb();
                    };
                    tx.onerror = () => reject(tx.error);
                };
                req.onerror = () => reject(req.error);
            });
        },
        { html: PROBE_COMPONENT_HTML, secret: SENTINEL },
    );

    await page.locator('#head-bottom-preview').click();
    await expect(page.locator('#previewsidenav')).toHaveClass(/active/);
    const frame = page.frameLocator('#preview-iframe');
    await frame.locator('#custom-content').waitFor({ state: 'attached', timeout: 60_000 });

    const warning = page.locator('#preview-active-content-button');
    await expect(warning).toBeVisible();
    await expect(warning).not.toHaveAttribute('aria-pressed');
    await expect(page.locator('#modalConfirm')).toBeHidden();
    const iframe = page.locator('#preview-iframe');
    await expect(iframe).toHaveAttribute('src', /^data:text\/html/);
    const sandbox = (await iframe.getAttribute('sandbox')) ?? '';
    expect(sandbox).toContain('allow-scripts');
    expect(sandbox).not.toContain('allow-same-origin');

    // The author's code runs — script and inline handler — …
    await expect.poll(() => frame.locator('body').getAttribute('data-marker'), { timeout: 30_000 }).toBe('ran');
    await expect.poll(() => frame.locator('body').getAttribute('data-handler')).toBe('ran');
    // … served well enough that MathJax, which fetches its components at runtime, typesets.
    await expect.poll(() => frame.locator('mjx-container').count(), { timeout: 30_000 }).toBeGreaterThan(0);

    // … and reaches nothing of the editor's.
    await frame.locator('#probe-result').waitFor({ state: 'attached' });
    const probe = JSON.parse((await frame.locator('#probe-result').textContent()) ?? '{}');
    expect(probe).toMatchObject({
        scheme: 'data:',
        referrer: '',
        require: 'undefined',
        process: 'undefined',
        Buffer: 'undefined',
    });
    expect(probe.origin).toBe('null');
    expect(probe.electronAPI).toBe('undefined');
    expect(probe.topElectronAPI).toMatch(/^THROWS:/);
    expect(probe.parentDocument).toMatch(/^THROWS:/);
    // The document's storage is its own, in memory (the external-media child gives a
    // sandboxed page one): the editor's value is not in it.
    expect(probe.localStorage).toBe('null');
    expect(probe.indexedDB).not.toContain(SENTINEL);

    // Record renderer placement without depending on Chromium's process model.
    const placement = await app.evaluate(({ webContents }) => {
        const editor = webContents.getAllWebContents().find(wc => wc.getURL().startsWith('app://localhost'));
        if (!editor) return null;
        const main = editor.mainFrame;
        return main.framesInSubtree
            .filter(f => f.url.startsWith('data:text/html') || f === main)
            .map(f => ({ url: f.url.slice(0, 40), processId: f.processId }));
    });
    test.info().annotations.push({ type: 'process-placement', description: JSON.stringify(placement) });
    console.log('PROCESS_PLACEMENT ' + JSON.stringify(placement));

    const opened = app.waitForEvent('window');
    await page.locator('#preview-extract-button').click();
    const popup = await opened;
    await popup.waitForURL('app://localhost/app/preview.html');
    const detached = popup.frameLocator('body > iframe[sandbox]');
    await expect(detached.locator('body')).toHaveAttribute('data-marker', 'ran');
    expect(
        await popup.evaluate(() => [window.opener === null, typeof (window as any).electronAPI, typeof require]),
    ).toEqual([true, 'undefined', 'undefined']);
    const prefs = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().map(w => {
            // Electron exposes this diagnostic in the main process but omits it from its public types.
            const contents = w.webContents as typeof w.webContents & {
                getLastWebPreferences(): Electron.WebPreferences;
            };
            const { sandbox, contextIsolation, nodeIntegration, webSecurity } = contents.getLastWebPreferences();
            return { sandbox, contextIsolation, nodeIntegration, webSecurity };
        }),
    );
    expect(prefs.length).toBeGreaterThanOrEqual(2);
    for (const settings of prefs) {
        expect(settings).toEqual({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true });
    }
    await page.locator('#previewsidenavclose').click();
    const second = JSON.parse((await detached.locator('#probe-result').textContent()) ?? '{}');
    expect(second).toEqual(probe);
    expect(await popup.evaluate(() => window.open('about:blank') === null)).toBe(true);
    // A canceled native navigation never commits, so observe it at the Electron boundary.
    const shell = await app.browserWindow(popup);
    const denied = await shell.evaluate(
        win =>
            new Promise<boolean>(resolve => {
                win.webContents.once('will-navigate', (event: Electron.Event) => resolve(event.defaultPrevented));
                void win.webContents.executeJavaScript("location.href = 'app://localhost/'");
            }),
    );
    expect(denied).toBe(true);
    expect(await popup.evaluate(() => location.href)).toBe('app://localhost/app/preview.html');
    const child = popup.frames().find(frame => frame.parentFrame() === popup.mainFrame());
    expect(await child?.evaluate(() => document.getElementById('probe-result')?.textContent)).toBe(
        JSON.stringify(probe),
    );

    await page.evaluate(() => (window as any).eXeLearning.app.interface.previewButton.getPanel().resetToDefaultState());
    await expect.poll(() => popup.isClosed()).toBe(true);
});
