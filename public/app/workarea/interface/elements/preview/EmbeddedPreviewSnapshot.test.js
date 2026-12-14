import { describe, expect, it, vi } from 'vitest';
import {
    EMBEDDED_PREVIEW_SANDBOX,
    EmbeddedPreviewSnapshot,
    selfHostedPreviewSnapshotConfig,
    validateEmbeddedPreviewConfig,
} from './EmbeddedPreviewSnapshot.js';

describe('selfHostedPreviewSnapshotConfig', () => {
    it('builds a config for eXe\'s own capability routes', () => {
        expect(selfHostedPreviewSnapshotConfig()).toMatchObject({
            managementUrl: '/api/preview-snapshot/',
            servingBaseUrl: '/preview-snapshot/',
        });
    });

    it('prefixes BASE_PATH installs and strips trailing slashes', () => {
        expect(selfHostedPreviewSnapshotConfig('/exelearning/')).toMatchObject({
            managementUrl: '/exelearning/api/preview-snapshot/',
            servingBaseUrl: '/exelearning/preview-snapshot/',
        });
    });

    it('passes the same-origin validation the class enforces (dual config, one lifecycle)', () => {
        const validated = validateEmbeddedPreviewConfig(selfHostedPreviewSnapshotConfig());
        expect(validated.managementUrl.origin).toBe(window.location.origin);
        expect(validated.servingBaseUrl.origin).toBe(window.location.origin);
    });

    it('drives the full replace/dispose lifecycle against the self-hosted routes', async () => {
        const fetchImpl = vi
            .fn()
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ previewId: 'a'.repeat(32), previewUrl: `/preview-snapshot/${'a'.repeat(32)}/index.html` }),
            })
            .mockResolvedValueOnce({ ok: true, status: 204 });
        const client = new EmbeddedPreviewSnapshot(selfHostedPreviewSnapshotConfig(), {
            fetchImpl,
            zipSync: vi.fn(() => new Uint8Array([1])),
        });

        const url = await client.replace({ 'index.html': '<html></html>' });
        expect(url).toBe(`${window.location.origin}/preview-snapshot/${'a'.repeat(32)}/index.html`);
        expect(fetchImpl.mock.calls[0][0].pathname).toBe('/api/preview-snapshot/');

        await client.dispose();
        expect(fetchImpl.mock.calls[1][0].pathname).toBe(`/api/preview-snapshot/${'a'.repeat(32)}`);
        expect(fetchImpl.mock.calls[1][1].method).toBe('DELETE');
    });
});

describe('EmbeddedPreviewSnapshot', () => {
    it('validates same-origin management and serving URLs', () => {
        expect(
            validateEmbeddedPreviewConfig({ managementUrl: '/manage', servingBaseUrl: '/preview' }),
        ).toMatchObject({
            managementUrl: expect.objectContaining({ pathname: '/manage' }),
            servingBaseUrl: expect.objectContaining({ pathname: '/preview' }),
        });
        expect(() =>
            validateEmbeddedPreviewConfig({
                managementUrl: 'https://unrelated.example/manage',
                servingBaseUrl: '/preview',
            }),
        ).toThrow('editor origin');

        expect(
            validateEmbeddedPreviewConfig({
                managementUrl: '/manage',
                servingBaseUrl: '/preview',
                deleteUrlTemplate: '/cleanup?id={previewId}',
            }).deleteUrlTemplate.pathname,
        ).toBe('/cleanup');
    });

    it('applies an opaque sandbox without allow-same-origin', () => {
        const client = new EmbeddedPreviewSnapshot(
            { managementUrl: '/manage', servingBaseUrl: '/preview' },
            { fetchImpl: vi.fn(), zipSync: vi.fn() },
        );
        const iframe = document.createElement('iframe');
        client.applySandbox(iframe);
        expect(iframe.getAttribute('sandbox')).toBe(EMBEDDED_PREVIEW_SANDBOX);
        expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    });

    it('uploads a complete snapshot, replaces it by id, and cleans it up', async () => {
        const fetchImpl = vi
            .fn()
            .mockResolvedValueOnce({
                ok: true,
                json: async () => ({ previewId: 'capability-id' }),
            })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ previewId: 'capability-id' }) })
            .mockResolvedValueOnce({ ok: true, status: 204 });
        const zipSync = vi.fn(() => new Uint8Array([1, 2, 3]));
        const client = new EmbeddedPreviewSnapshot(
            {
                managementUrl: '/manage',
                servingBaseUrl: '/preview',
                managementHeaders: { 'X-CSRF-Token': 'token' },
            },
            { fetchImpl, zipSync },
        );

        expect(await client.replace({ 'index.html': new TextEncoder().encode('<html></html>').buffer })).toBe(
            `${window.location.origin}/preview/capability-id/index.html`,
        );
        await client.replace({ 'index.html': new ArrayBuffer(0) });
        const secondBody = fetchImpl.mock.calls[1][1].body;
        expect(secondBody.get('previewId')).toBe('capability-id');
        expect(fetchImpl.mock.calls[0][1]).toMatchObject({
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'X-CSRF-Token': 'token' },
        });

        await client.dispose();
        expect(fetchImpl.mock.calls[2][0].pathname).toBe('/manage/capability-id');
        expect(fetchImpl.mock.calls[2][1].method).toBe('DELETE');
    });

    it('starts a new snapshot when the host no longer holds the one it was asked to replace', async () => {
        const fetchImpl = vi
            .fn()
            .mockResolvedValueOnce({ ok: true, json: async () => ({ previewId: 'first-id' }) })
            .mockResolvedValueOnce({ ok: false, status: 404 })
            .mockResolvedValueOnce({ ok: true, json: async () => ({ previewId: 'second-id' }) });
        const client = new EmbeddedPreviewSnapshot(
            { managementUrl: '/manage', servingBaseUrl: '/preview' },
            { fetchImpl, zipSync: vi.fn(() => new Uint8Array([1])) },
        );
        await client.replace({ 'index.html': new ArrayBuffer(0) });

        expect(await client.replace({ 'index.html': new ArrayBuffer(0) })).toBe(
            `${window.location.origin}/preview/second-id/index.html`,
        );
        expect(fetchImpl.mock.calls[1][1].body.get('previewId')).toBe('first-id');
        expect(fetchImpl.mock.calls[2][1].body.has('previewId')).toBe(false);
        expect(fetchImpl.mock.calls[2][1].body.get('snapshot')).toBeInstanceOf(Blob);
    });

    it('does not ask twice when a first upload is not found, or a replacement is refused', async () => {
        const config = { managementUrl: '/manage', servingBaseUrl: '/preview' };
        const notFound = vi.fn().mockResolvedValue({ ok: false, status: 404 });
        const first = new EmbeddedPreviewSnapshot(config, { fetchImpl: notFound, zipSync: vi.fn(() => []) });
        await expect(first.replace({})).rejects.toThrow('(404)');
        expect(notFound).toHaveBeenCalledTimes(1);

        const refused = vi
            .fn()
            .mockResolvedValueOnce({ ok: true, json: async () => ({ previewId: 'first-id' }) })
            .mockResolvedValueOnce({ ok: false, status: 403 });
        const second = new EmbeddedPreviewSnapshot(config, { fetchImpl: refused, zipSync: vi.fn(() => []) });
        await second.replace({});
        await expect(second.replace({})).rejects.toThrow('(403)');
        expect(refused).toHaveBeenCalledTimes(2);
    });

    it('uses a same-origin delete URL template when the host cannot append path segments', async () => {
        const fetchImpl = vi
            .fn()
            .mockResolvedValueOnce({ ok: true, json: async () => ({ previewId: 'capability-id' }) })
            .mockResolvedValueOnce({ ok: true, status: 204 });
        const client = new EmbeddedPreviewSnapshot(
            {
                managementUrl: '/?rest_route=/preview-session/42',
                servingBaseUrl: '/',
                deleteUrlTemplate: '/?rest_route=/preview-session/42/{previewId}',
            },
            { fetchImpl, zipSync: vi.fn(() => new Uint8Array()) },
        );

        await client.replace({ 'index.html': '<html></html>' });
        await client.dispose();
        expect(fetchImpl.mock.calls[1][0].searchParams.get('rest_route')).toBe(
            '/preview-session/42/capability-id',
        );
    });

    it('substitutes a PATH-based delete template even though the URL constructor percent-encodes braces', async () => {
        const fetchImpl = vi
            .fn()
            .mockResolvedValueOnce({ ok: true, json: async () => ({ previewId: 'capability-id' }) })
            .mockResolvedValueOnce({ ok: true, status: 204 });
        const client = new EmbeddedPreviewSnapshot(
            {
                managementUrl: '/manage',
                servingBaseUrl: '/preview',
                deleteUrlTemplate: '/cleanup/{previewId}',
            },
            { fetchImpl, zipSync: vi.fn(() => new Uint8Array()) },
        );
        await client.replace({ 'index.html': '<html></html>' });
        await client.dispose();
        expect(fetchImpl.mock.calls[1][0].pathname).toBe('/cleanup/capability-id');
    });

    /**
     * A host that builds the template with its own URL class sends the placeholder already
     * percent-encoded (Moodle's moodle_url does). Refusing that form sent the delete to the
     * default target, which drops the query the host needs, and the snapshot was never deleted.
     */
    it('accepts a delete template whose placeholder the host percent-encoded', async () => {
        const fetchImpl = vi
            .fn()
            .mockResolvedValueOnce({ ok: true, json: async () => ({ previewId: 'capability-id' }) })
            .mockResolvedValueOnce({ ok: true, status: 200 });
        const client = new EmbeddedPreviewSnapshot(
            {
                managementUrl: '/manage.php?cmid=7&sesskey=abc',
                servingBaseUrl: '/preview.php',
                deleteUrlTemplate: '/manage.php?cmid=7&sesskey=abc&previewId=%7BpreviewId%7D',
            },
            { fetchImpl, zipSync: vi.fn(() => new Uint8Array()) },
        );
        await client.replace({ 'index.html': '<html></html>' });
        await client.dispose();
        const target = fetchImpl.mock.calls[1][0];
        expect(target.pathname).toBe('/manage.php');
        expect(Object.fromEntries(target.searchParams)).toEqual({
            cmid: '7',
            sesskey: 'abc',
            previewId: 'capability-id',
        });
    });

    it('fails closed when ZIP support or the host response is invalid', async () => {
        const withoutZip = new EmbeddedPreviewSnapshot(
            { managementUrl: '/manage', servingBaseUrl: '/preview' },
            { fetchImpl: vi.fn(), zipSync: null },
        );
        await expect(withoutZip.replace({})).rejects.toThrow('ZIP support');

        const invalidResponse = new EmbeddedPreviewSnapshot(
            { managementUrl: '/manage', servingBaseUrl: '/preview' },
            { fetchImpl: vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }), zipSync: vi.fn(() => []) },
        );
        await expect(invalidResponse.replace({})).rejects.toThrow('previewId');
    });
});
