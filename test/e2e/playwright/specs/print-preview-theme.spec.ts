import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { FrameLocator, Page } from '@playwright/test';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { test, expect } from '../fixtures/auth.fixture';
import { gotoWorkarea, waitForAppReady } from '../helpers/workarea-helpers';

/** Give the project a page with one block showing the given icon from the style. */
async function addBlockWithStyleIcon(page: Page, icon: string) {
    await page.evaluate(value => {
        const binding = (window as any).eXeLearning.app.project._yjsBridge.structureBinding;
        const parent = binding.createPage('Style');
        const block = binding.createBlock(parent.id, 'Block with a style icon');
        binding.updateBlock(block, { icon: { source: 'theme', value } });
        binding.createComponent(parent.id, block, 'text', { htmlContent: '<p>Some text</p>' });
    }, icon);
}

/** Open the print preview and wait until its document has been drawn. */
async function openPreview(page: Page): Promise<FrameLocator> {
    await page.evaluate(() => (window as any).eXeLearning.app.modals.printpreview.show());
    const overlay = page.locator('#printPreviewOverlay');
    await expect(overlay).toHaveAttribute('data-visible', 'true', { timeout: 15000 });
    await expect(overlay).toHaveAttribute('data-busy', 'false', { timeout: 60000 });
    return page.frameLocator('.print-preview-iframe');
}

/** Whether the block's icon has loaded: one that failed, or was never requested, has no width. */
async function iconLoaded(frame: FrameLocator): Promise<boolean> {
    const icon = frame.locator('.box-icon img');
    await expect(icon).toHaveCount(1);
    return icon.evaluate(img => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0);
}

/** The outline of the page's content, which each test style sets to a colour of its own. */
function contentOutline(frame: FrameLocator): Promise<string> {
    return frame
        .locator('.exe-content')
        .first()
        .evaluate(el => getComputedStyle(el).outlineColor);
}

/** An icon a style can ship, taken from a fixture style. */
function fixtureIcon(): Uint8Array {
    return unzipSync(readFileSync(path.resolve('test/fixtures/test-theme-with-icons.zip')))['icons/info.png'];
}

/** A style of its own, so that nothing else installed during the run can answer for it. */
function styleZip(name: string, css: string, files: Record<string, Uint8Array>): Buffer {
    return Buffer.from(
        zipSync({
            'config.xml': strToU8(
                `<?xml version="1.0" encoding="UTF-8"?><theme><name>${name}</name><title>${name}</title><version>1.0</version></theme>`,
            ),
            'style.css': strToU8(css),
            'style.js': strToU8('document.documentElement.dataset.printThemeScript = "loaded";'),
            ...files,
        }),
    );
}

test.describe('Print preview: the style', () => {
    test('loads the icons of a base style', async ({ authenticatedPage: page, createProject }) => {
        const uuid = await createProject(page, 'Print a base style');
        await gotoWorkarea(page, uuid);
        await waitForAppReady(page);
        await addBlockWithStyleIcon(page, 'activity');

        const frame = await openPreview(page);

        await expect.poll(() => iconLoaded(frame), { timeout: 15000 }).toBe(true);
    });

    test('keeps site theme code out of the editor and print preview', async ({
        authenticatedPage: page,
        createProject,
    }, testInfo) => {
        test.skip(testInfo.project.name === 'static', 'Site styles are installed through the server');

        const login = await page.request.post('/api/auth/login', {
            data: { email: 'admin@exelearning.test', password: 'AdminPass123!' },
        });
        expect(login.ok()).toBeTruthy();

        const name = `print-site-style-${Date.now()}`;
        const zip = styleZip(name, '.exe-content { outline: 3px solid rgb(1, 2, 3); }', {
            'icons/info.png': fixtureIcon(),
        });
        const upload = await page.request.post('/api/admin/themes/upload', {
            multipart: { file: { name: `${name}.zip`, mimeType: 'application/zip', buffer: zip } },
        });
        expect(upload.ok()).toBeTruthy();
        const style = await upload.json();

        try {
            const uuid = await createProject(page, 'Print a site style');
            await gotoWorkarea(page, uuid);
            await waitForAppReady(page);
            await page.evaluate(
                async id => (window as any).eXeLearning.app.themes.selectTheme(id, true, true),
                style.dirName,
            );
            await addBlockWithStyleIcon(page, 'info');

            const frame = await openPreview(page);

            expect(await contentOutline(frame)).not.toBe('rgb(1, 2, 3)');
            await expect(frame.locator('html')).not.toHaveAttribute('data-print-theme-script');
            await expect(frame.locator('link[href*="themes/base/base/style.css"]')).toHaveCount(1);
        } finally {
            await page.request.delete(`/api/admin/themes/${style.id}`);
        }
    });

    test('runs an imported theme only in the isolated interactive preview', async ({
        authenticatedPage: page,
        createProject,
    }) => {
        const uuid = await createProject(page, 'Print an imported style');
        await gotoWorkarea(page, uuid);
        await waitForAppReady(page);

        const name = `print-user-style-${Date.now()}`;
        const zip = styleZip(
            name,
            ':root { --custom-theme: active; } .exe-content { outline: 3px solid rgb(4, 5, 6); }',
            {
                'icons/eng_info.png': fixtureIcon(),
            },
        );
        await importUserStyle(page, name, zip);
        await addBlockWithStyleIcon(page, 'eng_info');

        expect(
            await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--custom-theme')),
        ).toBe('');
        await page.locator('#stylessidenavclose').click();
        await page.locator('#head-bottom-preview').click();
        const preview = page.frameLocator('#preview-iframe');
        const button = page.locator('#preview-active-content-button');
        await expect(preview.locator('html')).toHaveAttribute('data-print-theme-script', 'loaded');
        await expect(button).toBeHidden();
        expect(await preview.locator('html').evaluate(() => window.origin)).toBe('null');
        expect(await contentOutline(preview)).toBe('rgb(4, 5, 6)');
        const frame = await openPreview(page);
        expect(await contentOutline(frame)).not.toBe('rgb(4, 5, 6)');
        await expect.poll(() => iconLoaded(frame)).toBe(true);
        await expect(frame.locator('html')).not.toHaveAttribute('data-print-theme-script');
        await expect(frame.locator('link[href*="themes/base/base/style.css"]')).toHaveCount(1);
    });

    test('also withholds older content.css and default.js from print', async ({
        authenticatedPage: page,
        createProject,
    }) => {
        const uuid = await createProject(page, 'Print an older imported style');
        await gotoWorkarea(page, uuid);
        await waitForAppReady(page);

        const name = `print-older-style-${Date.now()}`;
        const zip = Buffer.from(
            zipSync({
                'config.xml': strToU8(
                    `<?xml version="1.0" encoding="UTF-8"?><theme><name>${name}</name><title>${name}</title><version>1.0</version></theme>`,
                ),
                'content.css': strToU8('.exe-content { outline: 3px solid rgb(10, 11, 12); }'),
                'default.js': strToU8('document.documentElement.dataset.printThemeScript = "older";'),
            }),
        );
        await importUserStyle(page, name, zip);
        await addBlockWithStyleIcon(page, 'info');

        const frame = await openPreview(page);

        expect(await contentOutline(frame)).not.toBe('rgb(10, 11, 12)');
        await expect(frame.locator('html')).not.toHaveAttribute('data-print-theme-script');
        await expect(frame.locator('script[src*="themes/base/base/style.js"]')).toHaveCount(1);
    });
});

/** Import a style from a ZIP through the Styles panel, and make it the project's style. */
async function importUserStyle(page: Page, name: string, zip: Buffer) {
    await page.locator('#dropdownStyles').click();
    await page.waitForSelector('#stylessidenav.active', { timeout: 5000 });
    await page.locator('#importedstylescontent-tab').click();
    await page
        .locator('#theme-file-import')
        .setInputFiles({ name: `${name}.zip`, mimeType: 'application/zip', buffer: zip });
    const id = await page
        .waitForFunction(
            prefix => {
                const installed = (window as any).eXeLearning?.app?.themes?.list?.installed || {};
                return (
                    Object.keys(installed).find(key => key.startsWith(prefix) && installed[key]?.isUserTheme) || null
                );
            },
            name,
            { timeout: 15000 },
        )
        .then(handle => handle.jsonValue() as Promise<string>);
    await page.evaluate(async theme => (window as any).eXeLearning.app.themes.selectTheme(theme, true, true), id);
}
