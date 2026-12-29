import { expect, test, type Page } from '@playwright/test';
import { unzipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

const project = path.resolve(__dirname, '../../../fixtures/really-simple-test-project.elpx');

const styled = path.resolve(__dirname, '../../../fixtures/basic-example-with-custom-theme.elpx');

async function prepareHost(page: Page, initialProjectUrl?: string, usePackageTheme = false) {
    await page.route('**/sample.elpx', route => route.fulfill({ path: project }));
    await page.route('**/styled.elpx', route => route.fulfill({ path: styled }));
    await page.route('**/unavailable.elpx', route => route.fulfill({ status: 503 }));
    // A real local response lets the browser classify both loopback origins correctly.
    await page.goto('/app/preview.html');
    // Firefox can run the iframe's init script before its own location is settled.
    const parentOrigin = new URL(page.url()).origin;
    await page.addInitScript(
        config => {
            if (window !== window.parent) (window as any).__EXE_EMBEDDING_CONFIG__ = config;
        },
        {
            initialProjectUrl,
            usePackageTheme,
            parentOrigin,
            trustedOrigins: [parentOrigin],
            hideUI: { saveButton: true },
        },
    );
}

async function embed(page: Page, initialProjectUrl?: string, usePackageTheme = false) {
    await prepareHost(page, initialProjectUrl, usePackageTheme);
    await page.evaluate(() => {
        const editor = document.createElement('iframe');
        window.addEventListener('message', event => {
            if (event.source !== editor.contentWindow || event.origin !== location.origin) return;
            const { type, requestId, projectImported, bytes } = event.data;
            if (type === 'EXELEARNING_READY' && event.data.capabilities?.includes('CONFIRM_SAVE')) {
                document.body.dataset.confirm = 'true';
            }
            if (type === 'STATE') document.body.dataset[requestId] = String(event.data.isDirty);
            if (type?.startsWith('DOCUMENT_LOAD')) {
                document.body.dataset.load = type;
                document.body.dataset.imported = String(projectImported);
            }
            if (requestId === 'export' && type === 'EXPORT_FILE') {
                const link = document.createElement('a');
                link.href = URL.createObjectURL(new Blob([bytes]));
                link.download = 'course.zip';
                link.click();
                URL.revokeObjectURL(link.href);
            }
            if (requestId === 'open') document.body.dataset.open = type;
            if (requestId === 'save' || requestId === 'retry') {
                document.body.dataset.save = type;
                if (bytes) document.body.dataset.size = String(bytes.byteLength);
            }
        });
        editor.src = '/index.html';
        document.body.append(editor);
    });
}

async function requestSave(page: Page) {
    await page.evaluate(() => {
        document
            .querySelector('iframe')!
            .contentWindow!.postMessage({ type: 'REQUEST_SAVE', requestId: 'save' }, location.origin);
    });
}

test('the optional reader resolves a game icon inside the opaque document', async ({ page }) => {
    await prepareHost(page);
    await page.addScriptTag({ url: '/app/common/exe_external_media/dist/exe-external-media-host.min.js' });
    await page.evaluate(async () => {
        const url = '/app/embedding/package-reader.min.js';
        const { renderPackage, PREVIEW_SANDBOX } = await import(url);
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', PREVIEW_SANDBOX);
        document.body.append(frame);
        const indexEntry = 'html/page.html';
        const entries = new Map([
            [
                indexEntry,
                '<head><script defer src="../init.js"></script></head><body><script src="../idevices/game/game.js"></script>',
            ],
            ['init.js', 'document.querySelector("img").alt = "Ready";'],
            [
                'idevices/game/game.js',
                'const path = "/missing/"; document.body.innerHTML = `<img src="${path}hint.svg">`;',
            ],
            ['idevices/game/hint.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="9"/>'],
        ]);
        const dispose = renderPackage(frame, { indexEntry, entries }, { child: '', root: '/' });
        window.addEventListener('pagehide', dispose, { once: true });
    });
    const image = page.frameLocator('iframe').locator('img');
    await expect(image).toHaveAttribute('src', /^blob:null\//);
    await expect(image).toHaveJSProperty('naturalWidth', 17);
    await expect(image).toHaveAttribute('alt', 'Ready');
});

test('a standalone reader uses packaged game images and the host controls page history', async ({ page }) => {
    await prepareHost(page);
    await page.addScriptTag({ url: '/app/common/exe_external_media/dist/exe-external-media-host.min.js' });
    await page.evaluate(async () => {
        const url = '/app/embedding/package-reader.min.js';
        const { renderPackage, PREVIEW_SANDBOX } = await import(url);
        const frame = document.createElement('iframe');
        frame.setAttribute('sandbox', PREVIEW_SANDBOX);
        document.body.append(frame);
        const indexEntry = 'index.html';
        const entries = new Map([
            [
                indexEntry,
                '<body><img data-idevice-path="idevices/game/"><a href="part/?q=echo#two">Next</a>' +
                    '<script>const img=document.images[0]; img.src=img.dataset.idevicePath+"level-"+2+".svg"</script>',
            ],
            ['idevices/game/level-2.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="17" height="9"/>'],
            ['part/index.html', '<p id="two">Two</p>'],
        ]);
        const dispose = renderPackage(
            frame,
            { indexEntry, entries },
            {
                child: await (
                    await fetch('/app/common/exe_external_media/dist/exe-external-media-child.min.js')
                ).text(),
                initial: { path: indexEntry, search: '?exe-presentation=0' },
                onNavigate: (position: { path: string }) => dispose.navigate(position),
            },
        );
        window.addEventListener('pagehide', dispose, { once: true });
    });
    const course = page.frameLocator('iframe');
    await expect(course.locator('img')).toHaveJSProperty('naturalWidth', 17);
    expect(await course.locator('body').evaluate(() => location.search)).toBe('?exe-presentation=0');
    // The reader lets the course go fullscreen. The grant names every origin: the document has
    // none, and a bare `fullscreen` names the origin of an address.
    await expect(page.locator('iframe')).toHaveAttribute('allow', /(^|; )fullscreen \*$/);
    expect(await course.locator('body').evaluate(() => document.fullscreenEnabled)).toBe(true);
    await course.locator('body').evaluate(body => {
        body.addEventListener('click', () => {
            localStorage.setItem('progress', '7');
            sessionStorage.setItem('timer', '42');
        });
    });
    await course.getByRole('link', { name: 'Next' }).click();
    await expect(course.locator('#two')).toHaveText('Two');
    expect(
        await course
            .locator('#two')
            .evaluate(() => [localStorage.getItem('progress'), sessionStorage.getItem('timer')]),
    ).toEqual(['7', '42']);
    expect(await course.locator('body').evaluate(() => [window.origin, location.search, location.hash])).toEqual([
        'null',
        '?q=echo',
        '#two',
    ]);
});

test('the distributed client opens and confirms a save without loading the optional reader', async ({ page }) => {
    await exerciseClient(page);
});

test('a host can open and confirm a save with a dedicated editor origin', async ({ page, baseURL }) => {
    const editor = new URL('/index.html', baseURL);
    editor.hostname = '127.0.0.1';
    await exerciseClient(page, editor.origin);
});

async function exerciseClient(page: Page, editorOrigin?: string) {
    await prepareHost(page);
    if (editorOrigin) expect(editorOrigin).not.toBe(new URL(page.url()).origin);
    const requests: string[] = [];
    page.on('request', request => requests.push(request.url()));
    const result = await page.evaluate(async origin => {
        const url = '/app/embedding/EmbeddingClient.js';
        const { EmbeddingClient } = await import(url);
        const manifest = await (await fetch('/app/embedding/manifest.json')).json();
        const iframe = document.createElement('iframe');
        const client = new EmbeddingClient(iframe, { editorOrigin: origin });
        try {
            const ready = client.ready();
            iframe.src = new URL('/index.html', origin ?? location.origin).href;
            document.body.append(iframe);
            const { capabilities } = await ready;
            const bytes = await (await fetch('/sample.elpx')).arrayBuffer();
            await client.openFile({ bytes, filename: 'sample.elpx' });
            const project = await client.requestSave();
            const clean = await project.confirm();
            return { manifest, capabilities, clean, size: project.bytes.byteLength };
        } finally {
            client.destroy();
            iframe.remove();
        }
    }, editorOrigin);
    expect(result.manifest.capabilities).toEqual(result.capabilities);
    expect(result.manifest.version).toBeTruthy();
    expect(result.manifest.build).toBeTruthy();
    expect(result.size).toBeGreaterThan(0);
    expect(result.clean).toBe(true);
    expect(requests.some(url => url.includes('package-reader.min.js'))).toBe(false);
}

test('a blank embedded editor still signals that it can receive OPEN_FILE', async ({ page }) => {
    await embed(page);
    await expect(page.locator('body')).toHaveAttribute('data-load', 'DOCUMENT_LOADED');
    await expect(page.locator('body')).toHaveAttribute('data-imported', 'false');
    await page.evaluate(async () => {
        const bytes = await (await fetch('/sample.elpx')).arrayBuffer();
        document
            .querySelector('iframe')!
            .contentWindow!.postMessage({ type: 'OPEN_FILE', requestId: 'open', data: { bytes } }, location.origin);
    });
    await expect(page.locator('body')).toHaveAttribute('data-open', 'OPEN_FILE_SUCCESS');
    await expect(page.locator('body')).toHaveAttribute('data-imported', 'true');
});

test('the configured package must be imported before an embedded save', async ({ page }) => {
    await embed(page, '/sample.elpx');
    await expect(page.locator('body')).toHaveAttribute('data-load', 'DOCUMENT_LOADED');
    await expect(page.locator('body')).toHaveAttribute('data-imported', 'true');
    await requestSave(page);
    await expect(page.locator('body')).toHaveAttribute('data-save', 'SAVE_FILE');
    await expect(page.locator('body')).toHaveAttribute('data-size', /^[1-9]\d+$/);
});

test('only a durable save of the latest edit clears the embedded document', async ({ page }) => {
    await embed(page, '/sample.elpx');
    const host = page.locator('body');
    await expect(host).toHaveAttribute('data-imported', 'true');
    await expect(host).toHaveAttribute('data-confirm', 'true');
    const edit = () =>
        page
            .frameLocator('iframe')
            .locator('body')
            .evaluate(() => {
                const { documentManager, structureBinding } = (window as any).eXeLearning.app.project._yjsBridge;
                structureBinding.createBlock(documentManager.getNavigation().get(0).get('id'), 'Draft');
            });
    const post = (type: string, requestId: string) =>
        page.evaluate(
            message => {
                document.querySelector('iframe')!.contentWindow!.postMessage(message, location.origin);
            },
            { type, requestId, data: { confirmSave: true } },
        );

    await edit();
    await post('REQUEST_SAVE', 'save');
    await expect(host).toHaveAttribute('data-save', 'SAVE_FILE');
    await post('GET_STATE', 'pending');
    await expect(host).toHaveAttribute('data-pending', 'true');
    await edit();
    await post('CONFIRM_SAVE', 'save');
    await expect(host).toHaveAttribute('data-save', 'STATE');
    await post('GET_STATE', 'newer');
    await expect(host).toHaveAttribute('data-newer', 'true');
    await post('REQUEST_SAVE', 'retry');
    await expect(host).toHaveAttribute('data-save', 'SAVE_FILE');
    await post('CONFIRM_SAVE', 'retry');
    await post('GET_STATE', 'stored');
    await expect(host).toHaveAttribute('data-stored', 'false');
});

test('the host receives the save shortcut without a local export', async ({ page }) => {
    await embed(page, '/sample.elpx');
    await expect(page.locator('body')).toHaveAttribute('data-imported', 'true');
    const editor = page.frameLocator('iframe');
    const body = editor.locator('body');
    await expect(body).toHaveAttribute('data-exe-hide-save', 'true');
    await body.evaluate(element => {
        document.querySelector('#navbar-button-save-offline')!.addEventListener('click', () => {
            element.dataset.download = 'true';
        });
        document.addEventListener('keydown', event => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
                event.preventDefault();
                element.dataset.hostSave = 'true';
            }
        });
    });
    await editor.locator('#head-bottom-preview').press('ControlOrMeta+s');
    await expect(body).not.toHaveAttribute('data-download', 'true');
    await expect(body).toHaveAttribute('data-host-save', 'true');
});

test('a failed initial download cannot save an empty replacement', async ({ page }) => {
    await embed(page, '/unavailable.elpx');
    await expect(page.locator('body')).toHaveAttribute('data-load', 'DOCUMENT_LOAD_ERROR');
    await requestSave(page);
    await expect(page.locator('body')).toHaveAttribute('data-save', 'REQUEST_SAVE_ERROR');
    await expect(page.locator('body')).toHaveAttribute('data-load', 'DOCUMENT_LOAD_ERROR');
});

test('a background export includes the package style without installing it', async ({ page }) => {
    await embed(page, '/styled.elpx', true);
    await expect(page.locator('body')).toHaveAttribute('data-imported', 'true');
    const download = page.waitForEvent('download');
    await page.evaluate(() => {
        document
            .querySelector('iframe')!
            .contentWindow!.postMessage(
                { type: 'REQUEST_EXPORT', requestId: 'export', data: { format: 'html5' } },
                location.origin,
            );
    });
    const output = unzipSync(readFileSync(await (await download).path()));
    const input = unzipSync(readFileSync(styled));
    for (const name of ['theme/content.css', 'theme/default.js']) {
        expect(output[name]).toBeDefined();
        expect(output[name]).toEqual(input[name]);
    }
});
