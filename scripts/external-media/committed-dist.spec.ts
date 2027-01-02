/**
 * The distribution is committed, because host plugins vendor it from the repository. A
 * change to the sources that was never rebuilt would ship one thing and test another.
 */
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

describe('the committed external-media distribution', () => {
    it('is what the sources build', () => {
        const result = spawnSync('bun', ['scripts/build-external-media.ts', '--check'], {
            cwd: join(import.meta.dir, '../..'),
            encoding: 'utf8',
        });

        expect(result.stderr).toBe('');
        expect(result.stdout).toContain('artifacts are up to date');
    });
});
