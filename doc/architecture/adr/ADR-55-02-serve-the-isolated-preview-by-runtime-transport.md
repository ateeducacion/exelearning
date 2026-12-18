---
id: ADR-55-02
title: "Use one local preview transport in every editor"
status: Proposed
date: 2026-12-14
tracking_issue: 55
deciders:
  - "@erseco"
reviewers: []
related:
  prs: [55, 2199, 2620]
  changes: [55-browser-preview-isolation]
  adrs: [ADR-55-01, ADR-55-03]
supersedes: [ADR-2429-01]
superseded_by: []
ai_assistance:
  tool: "Claude Code, Codex"
  model: "claude-fable-5-2, GPT-6"
---

# ADR-55-02: Use one local preview transport in every editor

## Context

The earlier proposal compared inlined `srcdoc` with a separate desktop
`preview://` protocol. The local renderer now sends a page and native Blob
handles through a MessageChannel. Each isolated document creates its own URLs.

## Problem

The desktop scheme duplicated project bytes in the main process. The HTTP
alternative required a ZIP, temporary storage, a session and cleanup in each
host. Previewing an unsaved page already requires a local HTML5 export.

## Decision drivers

Keep unsaved work local, support seeking and navigation, isolate desktop
privileges and separate publishing from authoring.

## Options considered

- Keep Electron snapshots for ordinary URL resolution. This also keeps IPC,
  window ownership, a privileged protocol and another lifecycle.
- Upload an archive from an embedded editor. This requires a second write path
  alongside saving and duplicates large assets on the server.
- Run the existing browser renderer everywhere. Resolve known resources in
  the page and use native media handles. Keep URL delivery for publication.

## Evidence

Before deleting the old paths we compared the same Signal Studio projects
in packaged Electron 45.6.1 on macOS arm64, including a 200 MiB MP4 and a
150 second WAV. The previous build sent 239,563,485 bytes of binary entries
on first activation of the large project. The shared renderer sent no project
bytes over the preview IPC API and played the MP4 after seeking to 608.5 s.
The panel, detached window, second editor and replacement with a legacy ELP
worked without the scheme. Relative computed images and embedded HTML needed
shared fixes. Computed module paths and fetch URLs already failed on the old
scheme.

Installed WordPress, Moodle and Omeka S editors showed unsaved edits, refreshed,
navigated and opened detached previews with no archive or management requests.
Explicit save used each existing host API. The released v4.0.6 editor predates
both this isolation model and the proposed temporary ZIP client.

## Decision

Use `SharedExporters.generatePreviewFiles` for all interactive previews.
`previewDocument.js` supplies a fixed `data:` bootstrap, checks the expected
frame, opaque origin, one-time token and transferred port, then sends one
page. Only embedded websites retain a page port. Their child documents can
request known HTML entries under the initial site directory. No request can
select a host URL or open a filesystem path. Close ports on replacement.

Open at the first page. Preserve the reader's page and fragment when
moving the panel or opening an independent tab. On refresh use the
exporter's page IDs to follow renames and moves. A new editor selection
takes precedence. Fall back to the first page if the old page is gone.
Replacing the project retires all of its views.

Keep `app://`, normal file operations and navigation policy in Electron.
Open `app://localhost/app/preview.html` without the editor preload. Only
the editor entry point in its own main frame can use guarded IPC. Keep Node
integration off, context isolation and renderer sandboxing on.

Retire the preview worker and the HTTP and Electron preview protocols.
The upgrade check in `public/app/app.js` uses the original registration
rules. An explicit editor base is relative to the origin. Otherwise the
page directory is the base. Retire only registrations whose scope and
workers all belong to this editor's old preview. Keep the migration until
every supported direct upgrade path, including dormant installations,
has passed through a release containing it. The PWA worker remains.

Published courses still need HTTP responses with a sandbox policy, a host
access decision and efficient delivery of large files.

## Consequences

The original desktop justification no longer holds for the supported
workflows. One window adapter remains. The editor must stay open for
navigation in its detached views. No transport selector or grant is needed.

## Risks

Local delivery is a finite package map. It cannot provide arbitrary module
graphs, computed network requests or offline copies of remote services.
Working set measurements include shared pages. Removing IPC does not
guarantee smaller total memory on every project.

## Validation

Run the preview, extracted website and worker upgrade Playwright cases and
`make test-e2e-electron`. Test installers with the matching static editor.
Inspect the preview request trace separately from save and publication.
For desktop compare the same local files, seek, detach, close and repeat.

## Follow-up work

Release the complete editor before upgrading the plugin pins. Publish the
viewer and editor files from the same tested build.

## References

- [Preview contract](../../development/preview-architecture.md)
- [Embedding](../../development/embedding.md)
- [Electron security recommendations](https://www.electronjs.org/docs/latest/tutorial/security)
- [Message identity and origin](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage)
- `app/main.js`, `app/ipc-sender-guard.js` and `test/e2e/electron/preview-isolation.spec.ts`
