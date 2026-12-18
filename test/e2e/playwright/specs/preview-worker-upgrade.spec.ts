import { test, expect } from '../fixtures/auth.fixture';
import { gotoWorkarea, waitForAppReady, getPreviewFrame, openPreviewPanel } from '../helpers/workarea-helpers';

// #2429 profiles may retain an activated worker that never answers. Do not query or revive it.
test('retires old preview workers and renders locally without changing the PWA registration', async ({
    authenticatedPage: page,
    createProject,
}) => {
    const uuid = await createProject(page, 'Preview after an upgrade');
    await page.addInitScript(() => {
        const operations: string[] = [];
        (window as any).workerOperations = operations;
        const registration = (scope: string, file: string) => ({
            scope: location.origin + scope,
            active: {
                scriptURL: location.origin + '/' + file,
                postMessage: () => operations.push('messaged ' + file),
            },
            unregister: async () => operations.push('removed ' + scope),
        });
        Object.defineProperty(navigator, 'serviceWorker', {
            configurable: true,
            value: {
                register: async (url: string) => operations.push('registered ' + url),
                getRegistrations: async () => [
                    registration('/viewer/', 'preview-sw.js?v=old'),
                    registration('/', 'service-worker.js'),
                    registration('/other/', 'other/preview-sw.js'),
                ],
            },
        });
    });
    await gotoWorkarea(page, uuid);
    await waitForAppReady(page);
    await openPreviewPanel(page);
    const root = getPreviewFrame(page).locator('html#exe-index');
    await expect(root).toBeAttached();
    expect(await root.evaluate(() => window.origin)).toBe('null');
    expect(await page.evaluate(() => (window as any).workerOperations)).toEqual(['removed /viewer/']);
});
