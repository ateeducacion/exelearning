/**
 * Tests for the public read-only viewer content service.
 *
 * The real exporter is replaced via dependency injection
 * (`configurePublicViewContent`) so these tests do not run the full export
 * pipeline; they focus on path safety, content-type resolution and caching.
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'bun:test';
import * as Y from 'yjs';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { getFilesDir, getProjectAssetsDir } from './file-helper';
import type { Kysely } from 'kysely';
import { db, resetClientCacheForTesting } from '../db/client';
import { up } from '../db/migrations/001_initial';
import { up as up008 } from '../db/migrations/008_project_public_view_id';
import { up as up009 } from '../db/migrations/009_project_public_view_enabled';
import { saveFullState } from '../db/queries';
import { now } from '../db/types';
import type { Project } from '../db/types';
import {
    buildHtml5PreviewExport,
    getPublicViewFile,
    normalizePublicViewPath,
    configurePublicViewContent,
    resetPublicViewContent,
    type ExportResult,
} from './public-view-content';

function makeProject(overrides: Partial<Project> = {}): Project {
    return {
        id: 1,
        uuid: 'project-uuid',
        public_view_id: 'public-id',
        public_view_enabled: 1,
        updated_at: 1000,
        ...overrides,
    } as Project;
}

function makeFiles(files: Record<string, string>) {
    return new Map(Object.entries(files).map(([name, text]) => [name, new TextEncoder().encode(text).buffer]));
}

describe('normalizePublicViewPath', () => {
    it('defaults an empty path to index.html', () => {
        expect(normalizePublicViewPath('')).toBe('index.html');
    });

    it('strips leading slashes', () => {
        expect(normalizePublicViewPath('/html/page.html')).toBe('html/page.html');
    });

    it('strips query strings and hashes', () => {
        expect(normalizePublicViewPath('index.html?t=1')).toBe('index.html');
        expect(normalizePublicViewPath('index.html#section')).toBe('index.html');
    });

    it('normalizes interior dot segments that stay inside the root', () => {
        expect(normalizePublicViewPath('a/b/../c.html')).toBe('a/c.html');
    });

    it('rejects path traversal', () => {
        expect(normalizePublicViewPath('../secret')).toBeNull();
        expect(normalizePublicViewPath('a/../../secret')).toBeNull();
        expect(normalizePublicViewPath('..')).toBeNull();
    });

    it('rejects encoded traversal', () => {
        expect(normalizePublicViewPath('%2e%2e%2fsecret')).toBeNull();
    });

    it('rejects malformed percent-encoding', () => {
        expect(normalizePublicViewPath('%ZZ')).toBeNull();
    });

    it('rejects NUL bytes', () => {
        expect(normalizePublicViewPath('a\0b')).toBeNull();
    });
});

describe('getPublicViewFile', () => {
    beforeEach(() => {
        resetPublicViewContent();
    });

    afterEach(() => {
        resetPublicViewContent();
    });

    it('serves a file from the export with the right content type', async () => {
        configurePublicViewContent({
            resolveVersion: async (): Promise<string> => '1',
            buildExport: async (): Promise<ExportResult> => ({
                success: true,
                data: makeFiles({ 'index.html': '<h1>hi</h1>' }),
            }),
        });

        const file = await getPublicViewFile(makeProject(), 'index.html');
        expect(file).not.toBeNull();
        expect(file!.contentType).toBe('text/html; charset=utf-8');
        expect(await new Response(file!.content).text()).toBe('<h1>hi</h1>');
    });

    it('serves nested files and resolves css/js/images content types', async () => {
        configurePublicViewContent({
            resolveVersion: async (): Promise<string> => '1',
            buildExport: async (): Promise<ExportResult> => ({
                success: true,
                data: makeFiles({
                    'html/page.html': '<p>p</p>',
                    'css/style.css': 'body{}',
                    'js/app.js': 'var x=1;',
                    'img/logo.png': 'PNG',
                }),
            }),
        });

        const project = makeProject();
        expect((await getPublicViewFile(project, 'html/page.html'))!.contentType).toBe('text/html; charset=utf-8');
        expect((await getPublicViewFile(project, 'css/style.css'))!.contentType).toBe('text/css; charset=utf-8');
        expect((await getPublicViewFile(project, 'js/app.js'))!.contentType).toBe(
            'application/javascript; charset=utf-8',
        );
        expect((await getPublicViewFile(project, 'img/logo.png'))!.contentType).toBe('image/png');
    });

    it('returns null for a missing file', async () => {
        configurePublicViewContent({
            resolveVersion: async (): Promise<string> => '1',
            buildExport: async (): Promise<ExportResult> => ({
                success: true,
                data: makeFiles({ 'index.html': 'x' }),
            }),
        });

        expect(await getPublicViewFile(makeProject(), 'does-not-exist.html')).toBeNull();
    });

    it('returns null for path traversal without building', async () => {
        let built = 0;
        configurePublicViewContent({
            buildExport: async (): Promise<ExportResult> => {
                built++;
                return { success: true, data: makeFiles({ 'index.html': 'x' }) };
            },
        });

        expect(await getPublicViewFile(makeProject(), '../../secret')).toBeNull();
        expect(built).toBe(0);
    });

    it('returns null when the export fails to build', async () => {
        configurePublicViewContent({
            resolveVersion: async (): Promise<string> => '1',
            buildExport: async (): Promise<ExportResult> => ({ success: false, error: 'boom' }),
        });

        expect(await getPublicViewFile(makeProject(), 'index.html')).toBeNull();
    });

    it('caches the generated files and rebuilds when the Yjs document version changes', async () => {
        // Regression: the cache must key on the persisted Yjs document version,
        // NOT on projects.updated_at. A Yjs edit bumps the document version but
        // never touches projects.updated_at, so keying on updated_at would serve
        // a stale public view after every edit.
        let built = 0;
        let docVersion = '1000';
        configurePublicViewContent({
            resolveVersion: async (): Promise<string> => docVersion,
            buildExport: async (): Promise<ExportResult> => {
                built++;
                return { success: true, data: makeFiles({ 'index.html': 'v' + built }) };
            },
        });

        // updated_at is intentionally held constant across edits to prove the
        // cache no longer depends on it.
        const project = makeProject({ updated_at: 1000 });
        await getPublicViewFile(project, 'index.html');
        await getPublicViewFile(project, 'index.html');
        expect(built).toBe(1); // second call served from cache

        // Simulate a persisted Yjs edit: the document version advances while
        // updated_at stays the same.
        docVersion = '2000';
        const file = await getPublicViewFile(makeProject({ updated_at: 1000 }), 'index.html');
        expect(built).toBe(2); // document version changed → rebuilt (fresh bytes)
        expect(await new Response(file!.content).text()).toBe('v2');
    });

    it('serves stale-free bytes after a persisted edit even when updated_at is unchanged', async () => {
        // End-to-end of the staleness fix: an edit changes the served bytes.
        let docVersion = '100';
        let html = '<h1>original</h1>';
        configurePublicViewContent({
            resolveVersion: async (): Promise<string> => docVersion,
            buildExport: async (): Promise<ExportResult> => ({
                success: true,
                data: makeFiles({ 'index.html': html }),
            }),
        });

        const before = await getPublicViewFile(makeProject({ updated_at: 555 }), 'index.html');
        expect(await new Response(before!.content).text()).toBe('<h1>original</h1>');

        // Persist an edit: content + document version change, updated_at does not.
        html = '<h1>edited</h1>';
        docVersion = '200';

        const after = await getPublicViewFile(makeProject({ updated_at: 555 }), 'index.html');
        expect(await new Response(after!.content).text()).toBe('<h1>edited</h1>');
    });

    it('coalesces concurrent builds for the same project into one', async () => {
        let built = 0;
        configurePublicViewContent({
            resolveVersion: async (): Promise<string> => '1',
            buildExport: async (): Promise<ExportResult> => {
                built++;
                // Defer so both callers reach the builder before it resolves.
                await new Promise(resolve => setTimeout(resolve, 10));
                return { success: true, data: makeFiles({ 'index.html': 'x' }) };
            },
        });

        const project = makeProject();
        const [a, b] = await Promise.all([
            getPublicViewFile(project, 'index.html'),
            getPublicViewFile(project, 'index.html'),
        ]);

        expect(built).toBe(1); // single build shared by both concurrent callers
        expect(a).not.toBeNull();
        expect(b).not.toBeNull();
    });

    it('throws when the export exceeds the file-count limit', async () => {
        const tooMany: Record<string, string> = {};
        for (let i = 0; i < 5001; i++) {
            tooMany[`f${i}.txt`] = 'x';
        }
        configurePublicViewContent({
            resolveVersion: async (): Promise<string> => '1',
            buildExport: async (): Promise<ExportResult> => ({ success: true, data: makeFiles(tooMany) }),
        });

        await expect(getPublicViewFile(makeProject(), 'index.html')).rejects.toThrow(/too large/);
    });

    it('still counts the bytes of generated resources', async () => {
        const block = new ArrayBuffer(1024 * 1024);
        const data = new Map(Array.from({ length: 101 }, (_, i) => ['page-' + i, block] as const));
        configurePublicViewContent({
            resolveVersion: async () => '1',
            buildExport: async () => ({ success: true, data }),
        });
        await expect(getPublicViewFile(makeProject(), 'index.html')).rejects.toThrow(/too large/);
    });

    it('rejects stale paths and references from another project', async () => {
        for (const storagePath of ['../other', 'assets/other/film.mp4', 'assets/project-uuid/missing.mp4']) {
            configurePublicViewContent({
                resolveVersion: async () => storagePath,
                buildExport: async () => ({ success: true, data: new Map([['film.mp4', { storagePath }]]) }),
            });
            expect(await getPublicViewFile(makeProject(), 'film.mp4')).toBeNull();
        }
    });

    it('evicts the oldest project once the cache is full', async () => {
        let builds = 0;
        configurePublicViewContent({
            resolveVersion: async (): Promise<string> => '1',
            buildExport: async (): Promise<ExportResult> => {
                builds++;
                return { success: true, data: makeFiles({ 'index.html': 'x' }) };
            },
        });

        // One more project than the cache holds (MAX_CACHE_ENTRIES = 32).
        for (let i = 0; i <= 32; i++) {
            await getPublicViewFile(makeProject({ id: i, public_view_id: `pub-${i}` }), 'index.html');
        }
        expect(builds).toBe(33);

        // The newest project is still cached; the oldest was evicted and is rebuilt.
        await getPublicViewFile(makeProject({ id: 32, public_view_id: 'pub-32' }), 'index.html');
        expect(builds).toBe(33);
        await getPublicViewFile(makeProject({ id: 0, public_view_id: 'pub-0' }), 'index.html');
        expect(builds).toBe(34);
    });

    it('resolves an unknown/extension-less file to application/octet-stream', async () => {
        configurePublicViewContent({
            resolveVersion: async (): Promise<string> => '1',
            buildExport: async (): Promise<ExportResult> => ({
                success: true,
                data: makeFiles({
                    // No extension at all.
                    LICENSE: 'do-what-you-want',
                    // Unknown/binary-ish extension not in the MIME table.
                    'data.bin': 'binary',
                }),
            }),
        });

        const project = makeProject();
        expect((await getPublicViewFile(project, 'LICENSE'))!.contentType).toBe('application/octet-stream');
        expect((await getPublicViewFile(project, 'data.bin'))!.contentType).toBe('application/octet-stream');
    });
});

describe('buildHtml5PreviewExport (real exporter)', () => {
    let projectId: number;

    beforeAll(async () => {
        await resetClientCacheForTesting();
        await up(db);
        // 008/009 take the untyped schema builder (Kysely<unknown>), like the migrator passes it.
        await up008(db as unknown as Kysely<unknown>);
        await up009(db as unknown as Kysely<unknown>);

        const user = await db
            .insertInto('users')
            .values({
                email: 'public-view-export@test.com',
                user_id: 'public-view-export-user',
                password: 'x',
                roles: '["ROLE_USER"]',
                is_lopd_accepted: 1,
                is_active: 1,
                created_at: now(),
                updated_at: now(),
            })
            .executeTakeFirst();
        const project = await db
            .insertInto('projects')
            .values({
                uuid: 'public-view-export-project',
                title: 'Public view export',
                owner_id: Number(user.insertId),
                public_view_id: 'public-view-export-id',
                public_view_enabled: 1,
                created_at: now(),
            })
            .executeTakeFirst();
        projectId = Number(project.insertId);

        const ydoc = new Y.Doc();
        ydoc.transact(() => {
            const page = new Y.Map();
            page.set('id', 'page-1');
            page.set('pageId', 'page-1');
            page.set('pageName', 'Welcome page');
            page.set('children', new Y.Array());
            page.set('blocks', new Y.Array());
            ydoc.getArray('navigation').push([page]);
            const metadata = ydoc.getMap('metadata');
            metadata.set('title', 'Public view export');
            metadata.set('language', 'en');
            metadata.set('theme', 'base');
        });
        await saveFullState(db, projectId, Y.encodeStateAsUpdate(ydoc));
    });

    afterAll(async () => {
        await resetClientCacheForTesting();
    });

    it('exports the persisted Yjs document as HTML5 files', async () => {
        const project = (await db.selectFrom('projects').selectAll().where('id', '=', projectId).executeTakeFirst())!;

        const result = await buildHtml5PreviewExport(project);

        expect(result.success).toBe(true);
        const entry = result.data!.get('index.html');
        expect(entry).toBeInstanceOf(ArrayBuffer);
        expect(new TextDecoder().decode(entry as ArrayBuffer)).toContain('Welcome page');
    });
    it('keeps a 200 MiB movie on disk and serves only its exported name', async () => {
        const project = (await db.selectFrom('projects').selectAll().where('id', '=', projectId).executeTakeFirst())!;
        const root = getProjectAssetsDir(project.uuid);
        await mkdir(root, { recursive: true });
        const folder = await mkdtemp(join(root, 'public-view-'));
        const stored = join(folder, 'opaque-storage-name');
        const size = 200 * 1024 * 1024;
        const clientId = crypto.randomUUID();
        try {
            const handle = await open(stored, 'wx');
            try {
                await handle.write(Buffer.from('tail'), 0, 4, size - 4);
            } finally {
                await handle.close();
            }
            const asset = {
                project_id: project.id,
                client_id: clientId,
                filename: 'film.mp4',
                storage_path: relative(getFilesDir(), stored).replaceAll('\\', '/'),
                mime_type: 'video/mp4',
                file_size: String(size),
                created_at: now(),
                updated_at: now(),
            };
            await db.insertInto('assets').values(asset).execute();
            const name = 'content/resources/film.mp4';
            const item = await getPublicViewFile(project, name);
            expect(item?.contentType).toBe('video/mp4');
            expect(item?.content).toBeInstanceOf(Blob);
            const movie = item!.content as Blob;
            expect(movie.size).toBe(size);
            expect(await movie.slice(-4).text()).toBe('tail');
            expect(await getPublicViewFile(project, asset.storage_path)).toBeNull();
            await rm(stored);
            expect(await getPublicViewFile(project, name)).toBeNull();
        } finally {
            await db.deleteFrom('assets').where('client_id', '=', clientId).execute();
            await rm(folder, { recursive: true, force: true });
            resetPublicViewContent();
        }
    });
});
