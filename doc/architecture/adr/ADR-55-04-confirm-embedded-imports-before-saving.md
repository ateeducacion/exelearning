---
id: ADR-55-04
title: "Confirm embedded project imports before replacing a stored file"
status: Proposed
date: 2026-12-19
tracking_issue: 55
deciders: ["@erseco"]
reviewers: []
related:
  prs: [55]
  changes: [55-browser-preview-isolation]
  adrs: [ADR-55-01]
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Codex"
  model: "GPT-6"
---

# ADR-55-04: Confirm embedded project imports before replacing a stored file

## Context

The [embedded editor](../../development/embedding.md) can start empty, load
a URL or receive a file from its host. The UI can become ready after a download
fails or a user declines an import.

## Problem

How can a host tell whether it can replace the original file?

## Decision drivers

Preserve blank startup, prevent accidental replacement and keep the published
viewer independent of the installed editor.

## Options considered

- Infer success from the page count. A new project can also have one page.
- Require every host to fetch and send bytes. That changes existing URL integrations.
- Report the import result in the bridge that already handles opening and saving.

## Evidence

In [Procomún #317](https://github.com/INTEF-Proyectos/procomun/pull/317) an
over-limit media entry left the editor open with an empty document.
The [static regression test](../../../test/e2e/playwright/specs/embedding-import-static.spec.ts)
also reproduces the failure with an unavailable URL. In both Drive and
Procomún a rejected write could leave the editor marked clean. A successful
write after another edit could close the editor with changes still pending.

## Decision

Use the result of the [project import](../../../public/app/workarea/project/projectManager.js).
The [bridge](../../../public/app/core/EmbeddingBridge.js) reports
`DOCUMENT_LOADED` with `projectImported` or `DOCUMENT_LOAD_ERROR`.
Block host save and export requests while a configured file has not loaded.
Keep `OPEN_FILE` responses correlated and report cancellation as an error.

Advertise `CONFIRM_SAVE` on the existing bridge. Opted-in hosts confirm
the matching request only after storage succeeds. Compare the document
manager and its change counter with those at the start of export. Only
a matching revision becomes clean. Return the current dirty flag in `STATE`.
Keep the delivery behavior for hosts that have not opted in.

A disposable export frame cannot answer the style installation prompt.
When a host opts into `usePackageTheme`, the [project bridge](../../../public/app/yjs/YjsProjectBridge.js)
keeps the permitted package style in memory for that frame. Interactive
editing retains the installation prompt.

## Consequences

### Positive

A host can preserve the original file and explain how to retry.

### Negative

Hosts replacing existing files must require explicit confirmation from the editor.

### Neutral

An empty editor can still receive a file. Published packages need no editor.

## Risks

A host that synthesizes a ready event can miss a failed import. Successful byte
delivery still requires separate confirmation from the host's storage layer.

## Validation

Run the static regression above and the [bridge tests](../../../public/app/core/EmbeddingBridge.test.js)
for cancellation, retries, message sources and edits during a pending save. Compare the CSS
and JavaScript in the background export against the original ZIP entries.

## Follow-up work

Check the installed editor and host together when enabling in-place editing.

## References

- [Embedding protocol](../../development/embedding.md)
- [Preview isolation](ADR-55-01-isolate-author-and-theme-scripts-in-browser-previews.md)
