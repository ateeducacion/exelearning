#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const root = join(import.meta.dir, '..');
export const readerPath = join(root, 'public/app/embedding/package-reader.min.js');

// Keep ZIP decoding out of the editor graph. Hosts can copy this single ES module.
export async function buildPackageReader() {
    const license = readFileSync(join(root, 'node_modules/fflate/LICENSE'), 'utf8').trimEnd();
    const result = await build({
        absWorkingDir: root,
        entryPoints: ['public/app/embedding/PackageReader.js'],
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        bundle: true,
        minify: true,
        write: false,
        banner: { js: `/*! eXeLearning browser reader, AGPL-3.0. Includes fflate.\n${license}\n*/` },
    });
    return result.outputFiles[0].text;
}

if (import.meta.main) writeFileSync(readerPath, await buildPackageReader());
