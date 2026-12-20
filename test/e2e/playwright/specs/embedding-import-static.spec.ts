import { expect, test, type Page } from '@playwright/test';
import { unzipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

const project = path.resolve(__dirname, '../../../fixtures/really-simple-test-project.elpx');

const styled = path.resolve(__dirname, '../../../fixtures/basic-example-with-custom-theme.elpx');

async function embed(page: Page, initialProjectUrl?: string, usePackageTheme = false) {
    await page.route('**/host.html', route => route.fulfill({ contentType: 'text/html', body: '<body></body>' }));
    await page.route('**/sample.elpx', route => route.fulfill({ path: project }));
    await page.route('**/styled.elpx', route => route.fulfill({ path: styled }));
    await page.route('**/unavailable.elpx', route => route.fulfill({ status: 503 }));
    await page.goto('/host.html');
    // Firefox can run the iframe's init script before its own location is settled.
    const parentOrigin = new URL(page.url()).origin;
    await page.addInitScript(
        config => {
            if (window !== window.parent) (window as any).__EXE_EMBEDDING_CONFIG__ = config;
        },
        { initialProjectUrl, usePackageTheme, parentOrigin, trustedOrigins: [parentOrigin] },
    );
    await page.evaluate(() => {
        const editor = document.createElement('iframe');
        window.addEventListener('message', event => {
            if (event.source !== editor.contentWindow || event.origin !== location.origin) return;
            const { type, requestId, projectImported, bytes } = event.data;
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
