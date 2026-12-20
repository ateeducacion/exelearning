import { expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { buildPackageReader, readerPath } from './build-package-reader';

it('ships the current standalone reader and fflate license', async () => {
    const reader = await buildPackageReader();
    expect(reader).toContain('Permission is hereby granted');
    expect(readFileSync(readerPath, 'utf8'), 'Run bun scripts/build-package-reader.ts').toBe(reader);
});
