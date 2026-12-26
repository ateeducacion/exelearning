import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ARTIFACT_NAMES, DIST_DIR, ENTRIES, VERIFIER_NAME, VERIFIER_SOURCE } from './sources';

const ROOT = join(import.meta.dir, '../..');
const read = (relative: string) => readFileSync(join(ROOT, relative), 'utf8');
const GRANT = 'SPDX-License-Identifier: AGPL-3.0-or-later OR GPL-3.0-or-later';

describe('source set', () => {
    it('points at files that exist', () => {
        for (const relative of Object.values(ENTRIES)) {
            expect(existsSync(join(ROOT, relative)), `missing source: ${relative}`).toBe(true);
        }
    });

    it('publishes the child globals from its own entry', () => {
        expect(read(ENTRIES.child)).toContain('publishChild');
    });

    /** Players are driven by raw `postMessage`: no provider SDK is ever bundled. */
    it.each(['child', 'host'] as const)('carries no provider SDK code in the %s bundle', which => {
        const built = read(join(DIST_DIR, ARTIFACT_NAMES[which]));
        expect(built).not.toContain('YT.Player');
        expect(built).not.toContain('Vimeo.Player');
    });

    /**
     * A module that esbuild wraps for CommonJS is named in the output by its path from the
     * directory the build ran in, and costs every package the wrappers besides. So the same
     * sources would give other bytes, and another build hash, from another directory.
     */
    it.each(['child', 'host'] as const)('names no source file in the %s bundle', which => {
        // A boolean, so that a failure does not print the bundle.
        expect(read(join(DIST_DIR, ARTIFACT_NAMES[which])).includes('src/shared/external-media')).toBe(false);
    });

    /** One function, called on the spot: a host adds it with a script tag and gets no new global from that. */
    it.each(['child', 'host'] as const)('builds the %s bundle as a plain script that declares nothing', which => {
        const code = read(join(DIST_DIR, ARTIFACT_NAMES[which])).replace(/^\/\*![\s\S]*?\*\/\n/, '');
        expect(/^"use strict";\(\(\)=>\{[\s\S]*\}\)\(\);\n$/.test(code)).toBe(true);
    });

    /**
     * The privilege split is the whole point of shipping two bundles: the child runs
     * inside untrusted author content and must never contain the trusted half.
     */
    it('keeps the trusted half out of the child bundle', () => {
        expect(read(ENTRIES.child)).not.toContain('host-entry');
    });

    it('keeps the in-content half out of the host bundle', () => {
        expect(read(ENTRIES.host)).not.toContain('child-entry');
    });

    /** Every distributed source carries the dual grant the family is published under. */
    it('only bundles entries that carry the dual-licence grant', () => {
        for (const relative of Object.values(ENTRIES)) {
            expect(read(relative), `missing SPDX grant: ${relative}`).toContain(GRANT);
        }
    });

    /**
     * A plugin that vendors a minified file it cannot check is worse off than one reading
     * our source, so the means of checking has to travel with it.
     */
    it('ships a verifier a consumer can run, carrying the same grant', () => {
        expect(existsSync(join(ROOT, VERIFIER_SOURCE))).toBe(true);
        expect(VERIFIER_NAME.endsWith('.mjs'), 'must run under plain node, with no toolchain').toBe(true);

        const source = read(VERIFIER_SOURCE);
        expect(source).toContain(GRANT);
        // Dependency-free: a PHP plugin's CI has no install step to give it anything else.
        expect(source).not.toMatch(/from '(?!node:)[^']+'/);
    });

    it('names artifacts by privilege, in a stable dist location', () => {
        expect(ARTIFACT_NAMES.child).toContain('child');
        expect(ARTIFACT_NAMES.host).toContain('host');
        expect(DIST_DIR).toContain('exe_external_media');
    });
});
