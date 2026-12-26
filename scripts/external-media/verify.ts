/**
 * Verify a built external-media distribution.
 *
 * A mechanical check: the artifacts are present, they hash to what the manifest says, they
 * carry their licence grant, and the child bundle is inside its size budget.
 *
 * Runs in core after a build, and in every client against the copy it vendored.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { verifyVendoredArtifacts } from './dist-verifier.mjs';
import { ARTIFACT_NAMES } from './sources';

export { EXPECTED_GRANT as REQUIRED_GRANT, MANIFEST_FILE } from './dist-verifier.mjs';

/**
 * Ceiling for the minified+gzipped child bundle.
 *
 * A host adds the child to every page of every package it serves, so these are bytes on
 * every page view of every course, not a build statistic. The ceiling is 10 KiB: a change to
 * the child has to pay for itself, and an accidental import of something large is caught.
 *
 * It was 8 KiB until the child began to keep a video an iDevice drives in the page. Only the
 * child can see where the element is, what clips it and what covers it, and it has to tell
 * the host each time that changes. That is about 2 KiB, with nothing left in the child that
 * the host could do for it.
 */
export const CHILD_GZIP_BUDGET_BYTES = 10 * 1024;

/** Core and plugins run the same integrity checks. Only the producer enforces the size budget. */
export function verifyArtifacts(dir: string): string[] {
    const problems = verifyVendoredArtifacts(dir);
    const child = join(dir, ARTIFACT_NAMES.child);
    if (existsSync(child)) {
        const gzipped = gzipSync(readFileSync(child), { level: 9 }).length;
        if (gzipped > CHILD_GZIP_BUDGET_BYTES) {
            problems.push('child: gzip budget exceeded — ' + gzipped + ' B > ' + CHILD_GZIP_BUDGET_BYTES + ' B');
        }
    }
    return problems;
}
