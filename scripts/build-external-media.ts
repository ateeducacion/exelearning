#!/usr/bin/env bun
/**
 * Build the distributable external-media artifacts.
 *
 * Produces two bundles split by privilege boundary — a CHILD that runs inside
 * untrusted author content, and a HOST that runs on the trusted page — plus a manifest
 * (hashes, versions) so a host plugin can vendor verified bytes instead of hand-copying
 * our source.
 *
 * Each bundle is one canonical TypeScript entry bundled down to a classic script with no
 * imports, so a host adds it to a page with one script tag.
 *
 *   bun scripts/build-external-media.ts [--check]
 *
 * `--check` builds into a temporary directory and fails if the result differs from
 * what is already on disk (reproducibility / "did you forget to rebuild?").
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build, transform } from 'esbuild';
import { buildManifest } from './external-media/manifest';
import { verifyArtifacts, CHILD_GZIP_BUDGET_BYTES } from './external-media/verify';
import { ARTIFACT_NAMES, DIST_DIR, ENTRIES, VERIFIER_NAME, VERIFIER_SOURCE } from './external-media/sources';

const ROOT = join(import.meta.dir, '..');

function read(relative: string): string {
    return readFileSync(join(ROOT, relative), 'utf8');
}

/**
 * Bundle a canonical TypeScript entry down to a single classic script.
 *
 * `format: 'iife'` with no `globalName` is what makes the output a plain script that
 * publishes nothing of its own — the entry's own `window.*` assignments are the entire
 * public surface. ES2017 keeps it parseable by the older engines a package can be opened
 * in.
 *
 * The entries are ES modules (each ends its imports with `export {}`), so the modules are
 * joined into that one function as they are. Read as CommonJS, which is what this package's
 * `"type"` makes of a file with no export, each would be wrapped and named by its path from
 * the working directory: more bytes in every package, and bytes that depend on where the
 * build ran.
 */
async function bundleEntry(relative: string, label: string): Promise<string> {
    const result = await build({
        entryPoints: [join(ROOT, relative)],
        bundle: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        target: 'es2017',
        legalComments: 'inline', // keep the dual-licence notices
        logLevel: 'silent',
    });
    for (const warning of result.warnings) {
        console.warn(`[external-media] ${label}: ${warning.text}`);
    }
    const [output] = result.outputFiles;
    if (!output) throw new Error(`[external-media] ${label}: esbuild produced no output for ${relative}`);
    return `/* ${relative} */\n${output.text}`;
}

/**
 * The banner every artifact carries.
 *
 * A `/*!` legal comment rather than the sources' own JSDoc headers, because esbuild — like
 * every minifier — drops ordinary comments, so the grants written in the sources do NOT
 * survive into the output. These bytes are vendored into five host-plugin repositories
 * that never see our source tree, and a grant that does not travel with the file it
 * licenses is no grant at all to whoever received it. `verifyArtifacts`
 * enforces this on the output, not on the input, for exactly that reason.
 */
function banner(label: string): string {
    return [
        '/*!',
        ` * eXeLearning external-media ${label} bundle — https://github.com/exelearning/exelearning`,
        ' *',
        ' * Copyright (C) 2026 eXeLearning Team',
        ' *',
        ' * Dual-licensed so these bytes can ship inside eXeLearning (AGPL-3.0-or-later)',
        ' * and inside the GPL-3.0-or-later host plugins without either project',
        ' * relicensing them. Combining is already permitted by GPLv3 s13 and AGPLv3 s13;',
        ' * combining never relicenses, so this grant is what makes vendoring lawful.',
        ' *',
        ` * SPDX-License-Identifier: AGPL-3.0-or-later OR GPL-3.0-or-later`,
        ' */',
        '',
    ].join('\n');
}

async function minify(source: string, label: string): Promise<string> {
    const result = await transform(source, {
        loader: 'js',
        minify: true,
        target: 'es2017',
        legalComments: 'inline',
    });
    if (result.warnings.length) {
        for (const warning of result.warnings) {
            console.warn(`[external-media] ${label}: ${warning.text}`);
        }
    }
    return `${banner(label)}${result.code}`;
}

async function buildInto(outDir: string): Promise<void> {
    const child = await minify(await bundleEntry(ENTRIES.child, 'child'), 'child');
    const host = await minify(await bundleEntry(ENTRIES.host, 'host'), 'host');

    const manifest = buildManifest({
        artifacts: {
            child: { path: ARTIFACT_NAMES.child, contents: child },
            host: { path: ARTIFACT_NAMES.host, contents: host },
        },
    });

    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, ARTIFACT_NAMES.child), child);
    writeFileSync(join(outDir, ARTIFACT_NAMES.host), host);
    writeFileSync(join(outDir, 'exe-external-media.manifest.json'), `${JSON.stringify(manifest, null, 4)}\n`);
    // Verbatim, and deliberately NOT covered by the manifest: a digest of the checker,
    // listed by the thing it checks, would only ever confirm itself.
    writeFileSync(join(outDir, VERIFIER_NAME), read(VERIFIER_SOURCE));
}

/** `--out <dir>`: build somewhere other than the repository's dist (tests, packaging). */
function outDirFromArgv(): string {
    const index = process.argv.indexOf('--out');
    if (index !== -1 && process.argv[index + 1]) {
        const value = process.argv[index + 1];
        return value.startsWith('/') ? value : join(process.cwd(), value);
    }
    return join(ROOT, DIST_DIR);
}

async function main(): Promise<void> {
    const check = process.argv.includes('--check');
    const outDir = outDirFromArgv();

    if (check) {
        const tmpDir = join(ROOT, `${DIST_DIR}.check`);
        rmSync(tmpDir, { recursive: true, force: true });
        await buildInto(tmpDir);
        let differs = false;
        // The verifier is compared too: it ships to consumers, so an edit that was never
        // rebuilt would leave plugins running a different checker from the one in tree.
        for (const name of [
            ARTIFACT_NAMES.child,
            ARTIFACT_NAMES.host,
            'exe-external-media.manifest.json',
            VERIFIER_NAME,
        ]) {
            const built = readFileSync(join(tmpDir, name), 'utf8');
            const onDisk = existsSync(join(outDir, name)) ? readFileSync(join(outDir, name), 'utf8') : null;
            if (built !== onDisk) {
                console.error(`[external-media] ${name} differs from the committed build`);
                differs = true;
            }
        }
        rmSync(tmpDir, { recursive: true, force: true });
        if (differs) {
            console.error('\nRun `bun scripts/build-external-media.ts` and commit the result.');
            process.exit(1);
        }
        console.log('[external-media] artifacts are up to date');
        return;
    }

    await buildInto(outDir);

    const problems = verifyArtifacts(outDir);
    if (problems.length) {
        console.error('[external-media] the build produced a distribution that does not verify:');
        problems.forEach(problem => console.error(`  - ${problem}`));
        process.exit(1);
    }

    const childBytes = readFileSync(join(outDir, ARTIFACT_NAMES.child));
    const hostBytes = readFileSync(join(outDir, ARTIFACT_NAMES.host));
    const gz = (bytes: Buffer) => gzipSync(bytes, { level: 9 }).length;
    console.log(`[external-media] written to ${DIST_DIR}`);
    console.log(
        `  child ${childBytes.length} B raw / ${gz(childBytes)} B gzip ` +
            `(budget ${CHILD_GZIP_BUDGET_BYTES} B, see verify.ts)`,
    );
    console.log(`  host  ${hostBytes.length} B raw / ${gz(hostBytes)} B gzip`);
}

// Only run when invoked directly, so the spec can import the helpers.
if (import.meta.main) {
    main().catch(error => {
        console.error(`[external-media] build failed: ${error instanceof Error ? error.message : error}`);
        process.exit(1);
    });
}

export { buildInto, minify };
