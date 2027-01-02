/**
 * Manifest for the distributable external-media artifacts.
 *
 * Host plugins copy the built artifacts plus this manifest, so "is the copy current and
 * intact?" is a hash comparison.
 */
import { createHash } from 'node:crypto';
import { INLINE_SLOT, INLINE_SLOT_V2, PROTOCOL_VERSION } from '../../src/shared/external-media/protocol/messages';

import { artifactHash } from './dist-verifier.mjs';

/** Bumped when the artifact set or its public API changes. */
export const LIBRARY_VERSION = '1.2.0-rc.3';

/**
 * The wire protocol the child and host speak. A client whose adapter was written
 * against a different major cannot safely load these artifacts.
 * Re-exported from the canonical message module, so the manifest cannot disagree with it.
 */
export { PROTOCOL_VERSION };

export interface ArtifactInput {
    /** Filename as published in the dist directory. */
    path: string;
    contents: string;
}

export interface ArtifactRecord {
    path: string;
    sha256: string;
    bytes: number;
}

export interface Manifest {
    libraryVersion: string;
    protocolVersion: number;
    capabilities: string[];
    buildHash: string;
    files: Record<string, ArtifactRecord>;
}

export function sha256(contents: string): string {
    return createHash('sha256').update(contents, 'utf8').digest('hex');
}

/**
 * Build the manifest for a set of artifacts.
 *
 * It depends on the public contract and artifact bytes (no commit, no date), so two
 * builds of the same sources give the same manifest wherever and whenever they run.
 */
export function buildManifest({ artifacts }: { artifacts: Record<string, ArtifactInput> }): Manifest {
    const files: Record<string, ArtifactRecord> = {};
    // Sorted so the manifest — and the build hash below — do not depend on the
    // order the caller happened to supply the artifacts in.
    for (const key of Object.keys(artifacts).sort()) {
        const artifact = artifacts[key];
        files[key] = {
            path: artifact.path,
            sha256: sha256(artifact.contents),
            bytes: Buffer.byteLength(artifact.contents, 'utf8'),
        };
    }

    const manifest = {
        libraryVersion: LIBRARY_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        capabilities: [INLINE_SLOT, INLINE_SLOT_V2, 'viewer-lifecycle-v1'],
        files,
    };
    return { ...manifest, buildHash: artifactHash(manifest) };
}
