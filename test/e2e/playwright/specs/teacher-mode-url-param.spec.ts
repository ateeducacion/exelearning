import { test, expect } from '../fixtures/auth.fixture';
import { waitForAppReady, gotoWorkarea, serveWebSiteExport } from '../helpers/workarea-helpers';

test.describe('Teacher Mode toggle (preview/export runtime)', () => {
    test('the isolated author preview offers teacher mode without revealing content', async ({
        authenticatedPage: page,
        createProject,
    }) => {
        await gotoWorkarea(page, await createProject(page, 'Teacher Mode in the isolated preview'));
        await waitForAppReady(page);
        await page.locator('#head-bottom-preview').click();
        const root = page.frameLocator('#preview-iframe').locator('html#exe-index');
        await expect.poll(() => root.evaluate(() => (window as any).$exeExport?.teacherMode?._showToggler)).toBe(true);
        expect(await root.evaluate(() => window.origin)).toBe('null');
        await expect(root).not.toHaveClass(/mode-teacher/);
    });

    test('the exported runtime keeps the teacher toggle off without a host parameter', async ({
        authenticatedPage: page,
        createProject,
    }) => {
        await gotoWorkarea(page, await createProject(page, 'Teacher Mode in the export'));
        await waitForAppReady(page);
        const origin = 'https://student.invalid';
        await serveWebSiteExport(page, origin);
        await page.goto(origin + '/index.html');
        await page.evaluate(() => localStorage.setItem('exeTeacherMode', '1'));
        await page.reload();
        expect(await page.evaluate(() => (window as any).$exeExport.teacherMode._showToggler)).toBe(false);
        await expect(page.locator('html')).not.toHaveClass(/mode-teacher/);
        await expect(page.locator('body')).not.toHaveClass(/exe-teacher-mode-toggler/);
    });
});
