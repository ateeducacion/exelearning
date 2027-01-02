/**
 * Types for `dist-verifier.mjs`, which has to stay plain ESM: it ships inside the
 * distribution and runs under bare `node` in a host plugin's CI. Its spec is TypeScript,
 * so the type-check needs this declaration; nothing loads it at run time.
 */
import type { Manifest } from './manifest';

export declare function artifactHash(manifest: Omit<Manifest, 'buildHash'>): string;
export declare const MANIFEST_FILE: string;
export declare const EXPECTED_GRANT: string;

/**
 * @param dir directory holding the vendored artifacts and their manifest
 * @param options the build hash published for the release that was meant to be vendored
 * @returns human-readable problems; empty means the copy is good
 */
export declare function verifyEditor(dir: string, options?: { expectBuildHash?: string }): string[];
export declare function verifyVendoredArtifacts(dir: string, options?: { expectBuildHash?: string }): string[];
