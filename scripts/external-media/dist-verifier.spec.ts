import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateEmbeddingManifest } from '../build-static-bundle';
import { verifyEditor, verifyVendoredArtifacts, EXPECTED_GRANT } from './dist-verifier.mjs';

/**
 * This verifier is what a HOST PLUGIN runs, not what our build runs, and the two answer
 * different questions.
 *
 * Ours asks "is this distribution well-formed?" — budgets, the licence grant,
 * reproducibility. A consumer cannot ask that: it has no build to compare against. It
 * asks "are these bytes the ones eXeLearning published, unmodified since?" — which is
 * answerable from the manifest alone, with nothing but Node and no dependencies.
 *
 * It ships INSIDE the distribution for the same reason the licence banner does: a check
 * that lives only in our repository is no check at all to whoever received the files.
 */
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

const GRANT = '/*! SPDX-License-Identifier: AGPL-3.0-or-later OR GPL-3.0-or-later */\n';
const CHILD = `${GRANT}child();`;
const HOST = `${GRANT}host();`;

let dir: string;

function writeDist(over: { child?: string; host?: string; mutate?: (m: any) => void } = {}, target = dir) {
    const child = over.child ?? CHILD;
    const host = over.host ?? HOST;
    writeFileSync(join(target, 'exe-external-media-child.min.js'), child);
    writeFileSync(join(target, 'exe-external-media-host.min.js'), host);

    const files = {
        child: { path: 'exe-external-media-child.min.js', sha256: sha256(child), bytes: Buffer.byteLength(child) },
        host: { path: 'exe-external-media-host.min.js', sha256: sha256(host), bytes: Buffer.byteLength(host) },
    };
    const manifest: any = {
        libraryVersion: '1.2.0-rc.2',
        protocolVersion: 1,
        capabilities: ['inline-slot-v1', 'viewer-lifecycle-v1'],
        files,
    };
    const roles = Object.entries(files).map(([name, f]) => [name, f.path, f.sha256, f.bytes]);
    manifest.buildHash = sha256(JSON.stringify([manifest.libraryVersion, 1, manifest.capabilities, roles]));
    over.mutate?.(manifest);
    writeFileSync(join(target, 'exe-external-media.manifest.json'), JSON.stringify(manifest, null, 4));
}

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'exe-em-vendor-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('verifying a vendored distribution', () => {
    it('rejects a protocol mismatch before reading either script', () => {
        writeDist({ mutate: m => { m.protocolVersion = 2; } });
        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('protocol');
    });

    it('rejects a missing child or a role mapped to another file', () => {
        writeDist({ mutate: m => { delete m.files.child; } });
        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('host and child');
        writeDist({ mutate: m => { m.files.host.path = m.files.child.path; } });
        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('published paths');
    });

    it('covers the runtime version, capabilities and lengths with the pinned hash', () => {
        writeDist({ mutate: m => { m.libraryVersion = '1.0.0'; } });
        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('buildHash');
        writeDist({ mutate: m => { m.capabilities.pop(); } });
        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('buildHash');
        writeDist({ mutate: m => { delete m.capabilities; } });
        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('capabilities');
        writeDist({ mutate: m => { delete m.files.host.bytes; } });
        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('size mismatch');
    });

    it('accepts an untouched copy', () => {
        writeDist();
        expect(verifyVendoredArtifacts(dir)).toEqual([]);
    });

    /** The case this exists for: someone patched the vendored file instead of core. */
    it('catches a file edited after vendoring', () => {
        writeDist();
        const path = join(dir, 'exe-external-media-child.min.js');
        writeFileSync(path, `${readFileSync(path, 'utf8')}\n/* local hotfix */`);

        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('sha256');
    });

    it('catches a missing file', () => {
        writeDist();
        rmSync(join(dir, 'exe-external-media-host.min.js'));

        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('missing');
    });

    /**
     * Editing the file and the digest together is the obvious way around a per-file
     * check, so the build hash covers the digest list itself.
     */
    it('catches a manifest edited to cover the change', () => {
        writeDist();
        const path = join(dir, 'exe-external-media-child.min.js');
        const patched = `${readFileSync(path, 'utf8')}\n/* local hotfix */`;
        writeFileSync(path, patched);

        const manifestPath = join(dir, 'exe-external-media.manifest.json');
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        manifest.files.child.sha256 = sha256(patched);
        manifest.files.child.bytes = Buffer.byteLength(patched);
        writeFileSync(manifestPath, JSON.stringify(manifest, null, 4));

        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('buildHash');
    });

    it('reports a directory with no manifest at all', () => {
        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('manifest');
    });

    it('reports a manifest with no file list', () => {
        writeDist();
        writeFileSync(join(dir, 'exe-external-media.manifest.json'), JSON.stringify({ libraryVersion: '1.0.0' }));

        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('no file list');
    });

    it('reports an unreadable manifest rather than throwing', () => {
        writeDist();
        writeFileSync(join(dir, 'exe-external-media.manifest.json'), 'not json {');

        expect(() => verifyVendoredArtifacts(dir)).not.toThrow();
        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('manifest');
    });

    /** The grant has to travel with the bytes, so a consumer can check it did. */
    it('requires the dual-licence grant in what was vendored', () => {
        writeDist({ child: 'child();' });

        expect(verifyVendoredArtifacts(dir).join(' ')).toContain('licence');
    });

    it('exposes the grant it looks for, so a consumer can read it', () => {
        expect(EXPECTED_GRANT).toContain('AGPL-3.0-or-later OR GPL-3.0-or-later');
    });
});

describe('checking provenance against a published build', () => {
    /**
     * Integrity and provenance are different claims. The checks above prove nothing was
     * edited *after* vendoring; they cannot prove the copy came from us, because a
     * consistent forgery is easy to produce. That needs core's published buildHash,
     * obtained out of band.
     */
    it('confirms a copy that matches the published build hash', () => {
        writeDist();
        const manifest = JSON.parse(readFileSync(join(dir, 'exe-external-media.manifest.json'), 'utf8'));

        expect(verifyVendoredArtifacts(dir, { expectBuildHash: manifest.buildHash })).toEqual([]);
    });

    it('rejects a copy from a different build than the one expected', () => {
        writeDist();

        const problems = verifyVendoredArtifacts(dir, { expectBuildHash: 'f'.repeat(64) }).join(' ');
        expect(problems).toContain('buildHash');
        expect(problems).toContain('expected');
    });
});

/**
 * Run the real CLI under plain `node`, because that is literally the command a plugin's CI
 * will contain, and because the exit code is the part that CI acts on. Calling the
 * function directly would leave both the argument parsing and the exit codes untested.
 */
describe('the command a plugin runs in CI', () => {
    const VERIFIER = join(import.meta.dir, 'dist-verifier.mjs');

    function run(args: string[]): { status: number; output: string } {
        try {
            const output = execFileSync('node', [VERIFIER, ...args], { encoding: 'utf8', stdio: 'pipe' });
            return { status: 0, output };
        } catch (error) {
            const failure = error as { status?: number; stderr?: string; stdout?: string };
            return { status: failure.status ?? -1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
        }
    }

    it('checks a complete, incomplete and older editor without executing its files', () => {
        const media = join(dir, 'app/common/exe_external_media/dist');
        mkdirSync(media, { recursive: true });
        writeDist({}, media);
        expect(verifyEditor(dir)).toContain('Missing or invalid app/embedding/manifest.json');

        mkdirSync(join(dir, 'app/embedding'));
        for (const file of [
            'index.html', 'app/app.bundle.js', 'app/preview.html',
            'app/embedding/EmbeddingClient.js', 'app/embedding/package-reader.min.js',
        ]) {
            writeFileSync(join(dir, file), 'fixture');
        }
        const path = join(dir, 'app/embedding/manifest.json');
        writeFileSync(path, generateEmbeddingManifest('v4.1.0', 'abc1234'));
        expect(run(['--editor', dir]).status).toBe(0);
        expect(run(['--editor', dir, '--build-hash', 'other']).status).toBe(1);

        writeFileSync(join(dir, 'app/preview.html'), '');
        expect(verifyEditor(dir)).toEqual(['Missing or empty editor file: app/preview.html']);
        writeFileSync(path, JSON.stringify({ version: 'v4', capabilities: ['REQUEST_SAVE'] }));
        expect(verifyEditor(dir)).toContain('Missing editor version or build');
        expect(run(['--editor', dir]).output).toContain('Missing editor capability: OPAQUE_PREVIEW');
        writeFileSync(path, 'null');
        expect(verifyEditor(dir)).toContain('Missing editor capability: PROJECT_IMPORTED');
    });

    it('exits 0 and says so on an untouched copy', () => {
        writeDist();
        const { status, output } = run([dir]);

        expect(status).toBe(0);
        expect(output).toContain('verified');
    });

    /** A non-zero exit is the whole point: this is what fails the plugin's pipeline. */
    it('exits non-zero and names the file when one was edited', () => {
        writeDist();
        const path = join(dir, 'exe-external-media-child.min.js');
        writeFileSync(path, `${readFileSync(path, 'utf8')}\n/* local hotfix */`);

        const { status, output } = run([dir]);

        expect(status).toBe(1);
        expect(output).toContain('exe-external-media-child.min.js');
        expect(output).toContain('re-vendor');
    });

    it('accepts the published build hash and rejects a different one', () => {
        writeDist();
        const manifest = JSON.parse(readFileSync(join(dir, 'exe-external-media.manifest.json'), 'utf8'));

        expect(run([dir, '--build-hash']).status).toBe(1);
        expect(run([dir, '--build-hash', manifest.buildHash]).status).toBe(0);

        const wrong = run([dir, '--build-hash', 'f'.repeat(64)]);
        expect(wrong.status).toBe(1);
        expect(wrong.output).toContain('expected');
    });
});
