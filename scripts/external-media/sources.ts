/**
 * What each distributable bundle is built from, split by PRIVILEGE.
 *
 * Each bundle has exactly one source: a canonical TypeScript entry under
 * `src/shared/external-media/`, bundled by esbuild into a classic IIFE with no imports,
 * so a host adds it to a page with one script tag.
 */

/** Canonical TypeScript entries, bundled to classic IIFEs. */
export const ENTRIES = {
    child: 'src/shared/external-media/child-bundle.ts',
    host: 'src/shared/external-media/host-bundle.ts',
} as const;

/** Where the distribution is written, relative to the repository root. */
export const DIST_DIR = 'public/app/common/exe_external_media/dist';

export const ARTIFACT_NAMES = {
    child: 'exe-external-media-child.min.js',
    host: 'exe-external-media-host.min.js',
} as const;

/**
 * The consumer's verifier, copied verbatim into the distribution.
 *
 * It travels with the bytes it verifies for the same reason the licence banner does: a
 * check that lives only in this repository is no check at all to a plugin that vendored
 * the files. Copied rather than generated so what ships is reviewable, lintable source
 * with its own tests, not a string in a build script.
 */
export const VERIFIER_SOURCE = 'scripts/external-media/dist-verifier.mjs';
export const VERIFIER_NAME = 'verify.mjs';
