import { expect, test, type Page } from '@playwright/test';
import * as path from 'node:path';

const project = path.resolve(__dirname, '../../../fixtures/really-simple-test-project.elpx');

async function embed(page: Page, initialProjectUrl?: string) {
    await page.route('**/host.html', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }));
    await page.route('**/sample.elpx', route => route.fulfill({ path: project }));
    await page.route('**/unavailable.elpx', route => route.fulfill({ status: 503 }));
    await page.addInitScript(url => {
        if (window === window.parent) return;
        (window as any).__EXE_EMBEDDING_CONFIG__ = {
            initialProjectUrl: url,
            parentOrigin: location.origin,
            trustedOrigins: [location.origin],
        };
    }, initialProjectUrl);
    await page.goto('/host.html');
    await page.evaluate(() => {
        const editor = document.createElement('iframe');
        window.addEventListener('message', event => {
            if (event.source !== editor.contentWindow || event.origin !== location.origin) return;
            const { type, requestId, projectImported, bytes } = event.data;
            if (type?.startsWith('DOCUMENT_LOAD')) {
                document.body.dataset.load = type;
                document.body.dataset.imported = String(projectImported);
            }
            if (requestId === 'open') document.body.dataset.open = type;
            if (requestId === 'save') {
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

test('a failed initial download cannot save an empty replacement', async ({ page }) => {
    await embed(page, '/unavailable.elpx');
    await expect(page.locator('body')).toHaveAttribute('data-load', 'DOCUMENT_LOAD_ERROR');
    await requestSave(page);
    await expect(page.locator('body')).toHaveAttribute('data-save', 'REQUEST_SAVE_ERROR');
    await expect(page.locator('body')).toHaveAttribute('data-load', 'DOCUMENT_LOAD_ERROR');
});
