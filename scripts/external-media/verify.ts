/**
 * Verify a built external-media distribution.
 *
 * A mechanical check: the artifacts are present, they hash to what the manifest says, they
 * carry their licence grant, and the child bundle is inside its size budget.
 *
 * Runs in core after a build, and in every client against the copy it vendored.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { sha256, type Manifest } from './manifest';

export const MANIFEST_FILE = 'exe-external-media.manifest.json';

/**
 * Ceiling for the minified+gzipped child bundle.
 *
 * A host adds the child to every page of every package it serves, so these are bytes on
 * every page view of every course, not a build statistic. The ceiling leaves room for a
 * fix and still catches an accidental import of something large.
 */
export const CHILD_GZIP_BUDGET_BYTES = 8 * 1024;

/**
 * The grant that must survive into the shipped bytes.
 *
 * These artifacts are vendored into host-plugin repositories that never see our
 * source tree, so a licence notice that lives only in the source is no grant at all to
 * whoever received the file. Minifiers strip ordinary comments, which is precisely why
 * this is checked on the OUTPUT rather than trusted from the input.
 */
export const REQUIRED_GRANT = 'SPDX-License-Identifier: AGPL-3.0-or-later OR GPL-3.0-or-later';

function readJson<T>(path: string): T | null {
    try {
        return JSON.parse(readFileSync(path, 'utf8')) as T;
    } catch {
        return null;
    }
}

/**
 * @returns a list of human-readable problems; empty means the distribution is good.
 */
export function verifyArtifacts(dir: string): string[] {
    const problems: string[] = [];

    const manifestPath = join(dir, MANIFEST_FILE);
    if (!existsSync(manifestPath)) {
        return [`manifest is missing: expected ${MANIFEST_FILE} in ${dir}`];
    }
    const manifest = readJson<Manifest>(manifestPath);
    if (!manifest?.files) {
        return [`manifest is unreadable or has no file list: ${manifestPath}`];
    }

    for (const [key, record] of Object.entries(manifest.files)) {
        const artifactPath = join(dir, record.path);
        if (!existsSync(artifactPath)) {
            problems.push(`${key}: artifact is missing (${record.path})`);
            continue;
        }
        const contents = readFileSync(artifactPath, 'utf8');
        const actual = sha256(contents);
        if (actual !== record.sha256) {
            problems.push(`${key}: sha256 mismatch — the file changed after the build (${record.path})`);
        }
        const bytes = statSync(artifactPath).size;
        if (typeof record.bytes === 'number' && bytes !== record.bytes) {
            problems.push(`${key}: size mismatch — manifest says ${record.bytes}, on disk ${bytes}`);
        }
        if (!contents.includes(REQUIRED_GRANT)) {
            problems.push(
                `${key}: the dual-licence grant is missing from the shipped bytes (${record.path}). ` +
                    'Minifiers drop ordinary comments — the banner must be a /*! ... */ legal comment.',
            );
        }
        if (key === 'child') {
            const gzipped = gzipSync(Buffer.from(contents, 'utf8'), { level: 9 }).length;
            if (gzipped > CHILD_GZIP_BUDGET_BYTES) {
                problems.push(
                    `child: gzip budget exceeded — ${gzipped} B > ${CHILD_GZIP_BUDGET_BYTES} B. ` +
                        'A host adds this bundle to every page of the content it serves.',
                );
            }
        }
    }

    // Recompute the build hash from the recorded digests: a manifest whose buildHash
    // does not cover its own file list is not a manifest anyone should trust.
    const expectedBuildHash = sha256(
        Object.keys(manifest.files)
            .sort()
            .map(key => `${key}:${manifest.files[key].sha256}`)
            .join('\n'),
    );
    if (manifest.buildHash !== expectedBuildHash) {
        problems.push('buildHash does not match the manifest file list — the manifest was edited by hand');
    }

    return problems;
}
