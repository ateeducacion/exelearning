/**
 * Bundle bootstrap for the CHILD half: the code that runs inside untrusted author
 * content, where a host put it (the isolated preview, or a package an LMS plugin serves).
 *
 * Deliberately thin, and deliberately not imported by anything else. Everything it does
 * is a module-level side effect on the real `window`; the behaviour lives in
 * `child-entry.ts`, which is tested in full.
 *
 * The child self-starts, unlike the host: nothing inside the content document is going
 * to call it. Starting touches only a sandboxed document; anywhere else the page stays
 * exactly as authored.
 *
 * Copyright (C) 2026 eXeLearning Team
 *
 * Dual-licensed so this ONE file can ship inside eXeLearning (AGPL-3.0-or-later)
 * and inside the GPL-3.0-or-later host plugins (mod_exelearning) without either
 * project relicensing it. GPLv3 s13 and AGPLv3 s13 already permit COMBINING the
 * two, but combining never relicenses a file: only the copyright holder can offer
 * it under both, which is what this grant does. Keep this notice in every copy.
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later OR GPL-3.0-or-later
 */
import { installMemoryStorage } from './child/storage';
import { bootWhenReady, publishChild, startChild } from './child-entry';
import { receiveLinkPort } from './links';

// An ES module by its syntax. With no export the package's `"type": "commonjs"` decides, and
// esbuild then wraps every module behind a lazy initialiser that is named by its source path.
// biome-ignore lint/complexity/noUselessEmptyExport: it is what keeps those wrappers out of the bundle
export {};

declare const window: Record<string, unknown> & { document: unknown };

if (typeof window !== 'undefined') {
    // Now, not when the document is ready: the scripts after this one read it as they load.
    installMemoryStorage(window);
    if (window.origin === 'null' && window.parent !== window) receiveLinkPort(window as unknown as Window);
    const media = publishChild(window as never);
    bootWhenReady(window.document as never, () => startChild(window as never, media));
}
