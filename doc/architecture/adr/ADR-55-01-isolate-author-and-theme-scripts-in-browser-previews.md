---
id: ADR-55-01
title: "Isolate author and theme scripts on the first interactive preview"
status: Proposed
date: 2026-12-14
tracking_issue: 55
deciders:
  - "@erseco"
reviewers: []
related:
  prs: [55, 2199, 2620]
  changes: [55-browser-preview-isolation]
  adrs: [ADR-55-02, ADR-55-03]
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Claude Code and Codex"
  model: "claude-fable-5-2 and GPT-6"
---

# ADR-55-01: Isolate author and theme scripts on the first interactive preview

## Context

An imported lesson can contain executable HTML, custom CSS, inline event handlers,
head and footer markup and theme JavaScript. The person opening it may also hold a
platform session or have permission to change files on the desktop.

## Problem

The old script switch conflated the ability to run a lesson with permission to run
inside an editor. A theme can need JavaScript even when the author added none.

## Decision drivers

Keep author behavior visible before saving. Keep the editor, desktop bridge, print
surface and site credentials outside the lesson. Preserve the project for export.

## Options considered

- Filtering every preview changes the lesson, including interactive themes.
- A per-project grant needs correct invalidation after import and collaboration.
- An opaque document can run the complete lesson from its first page.

## Evidence

`preview-active-content.spec.ts` checks the first render, unpublished changes,
a detached tab and an export failure. `preview-isolation.spec.ts` checks desktop
windows. The same local viewer passed with Signal Studio in the three installed
editors and in packaged Electron. See [ADR-55-02](ADR-55-02-serve-the-isolated-preview-by-runtime-transport.md).

## Decision

Use an opaque sandbox for every interactive preview. The editor runs
`createReportingPreviewContentPolicy` on author fields and uses the selected
theme in the isolated document. The shield describes detected author scripts
or handlers, including SVG. Theme JavaScript alone leaves it hidden. The notice
mentions possible outbound requests. It grants no permissions.

Use bundled themes on the editing canvas and in print. The filtered policy in
`public/app/utils/previewContentPolicy.js` removes active author markup and CSS
breakouts from trusted output. Preserve trusted runtime assets. Keep imported
theme files with the project. Installing a theme remains a separate choice.

Require the expected window for messages. Discard the old panel and detached
views on project replacement and external changes. Close pending channels on
failure and leave the lesson unavailable if isolation cannot be established.

## Consequences

There is no activation state, saved consent or privileged interactive fallback.
The shield is informational. A project can contain active behavior that a
markup scan does not identify.

## Risks

Course scripts can observe course interactions, contact remote services and
consume resources. The host still needs authorization and input validation.
A sandbox cannot prove that a reported score is accurate.

## Validation

Check first paint with author, theme-only and plain projects. Repeat after an
import, a remote edit, failed generation and navigation. Check the trusted
canvas and print independently with the policy and exporter suites.

## Follow-up work

Keep the active-content report scoped to author fields when extending importers.

## References

- [Preview contract](../../development/preview-architecture.md)
- [HTML iframe sandbox](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox)
- `src/shared/export/adapters/PreviewDocumentAdapter.ts` and `public/app/workarea/interface/elements/previewPanel.js`
