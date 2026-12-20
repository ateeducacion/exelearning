---
tracking_issue: 55
title: "Browser preview isolation across editors and published packages"
status: draft
date: 2026-12-17
authors: ["https://github.com/ateeducacion/exelearning/pull/55"]
reviewers: []
implementation_prs: [55]
related_adrs: [ADR-55-01, ADR-55-02, ADR-55-03, ADR-55-04, ADR-55-05]
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Codex"
  model: "GPT-6"
---

# Browser preview isolation

The editor keeps its project, file handles and session in a trusted window. The
author and theme scripts run together in a fresh document for each page. The host
distinguishes messages by their sending window. Different sandboxes can all report
the same serialized origin, `null`.

| Component | Responsibility | Regression check |
|---|---|---|
| Editor and print | Use bundled themes on trusted surfaces. Keep imported style files in the project. | A script in a theme runs in the interactive preview and leaves the editing canvas untouched. |
| All editors | Send one page through a local port. Reuse native media handles. Permit additional pages only for an embedded website. | Seek in a large video, detach, close the panel and keep playing. |
| Host media player | Clip the provider frame to the content slot. Validate player actions and external links. | Scroll and resize the detached tab. Check that controls stay with the video and the editor cannot be reached. |
| Publishing host | Apply the sandbox to the frame and to direct document responses. Own permissions and grade updates. | Open the package and its document URL separately. Verify storage markers in the parent and submit a scored activity in Moodle. |

The [preview contract](../../../development/preview-architecture.md) describes the
[trust boundary](../../adr/ADR-55-01-isolate-author-and-theme-scripts-in-browser-previews.md),
[transports](../../adr/ADR-55-02-serve-the-isolated-preview-by-runtime-transport.md)
and [player](../../adr/ADR-55-03-play-external-media-on-the-trusted-host.md).

The embedded editors in [WordPress](https://github.com/ateeducacion/wp-exelearning/pull/1),
[Moodle](https://github.com/ateeducacion/moodle-mod_exelearning/pull/1) and
[Omeka S](https://github.com/ateeducacion/omeka-s-exelearning/pull/1) use the
same local path as the web, static, PWA and Electron editors. The packaged
desktop test used the browser renderer before the main-process transport was
removed. The editor needs no host endpoint for temporary previews.

[Procomún](https://github.com/INTEF-Proyectos/procomun/pull/317) uses the same
local preview. Editing or exporting an existing file requires
[confirmation of its import](../../adr/ADR-55-04-confirm-embedded-imports-before-saving.md).
Viewing a published package requires no editor.

[Optional host modules](../../adr/ADR-55-05-distribute-the-editor-client-and-local-reader.md)
let Drive, Nextcloud and Omeka share editor requests. Only Drive and
Omeka Playground need the complete ZIP reader.

For publication, WordPress and Omeka S vendor the namespace-isolated
[AssetResponse helper](https://github.com/ateeducacion/exelearning-content-delivery/pull/2).
Moodle uses its File API. Each host verifies the same viewer distribution,
owns its file access policy and requires a complete compatible editor for
in-place editing. See the [integration sequence](../../../development/preview-architecture.md).
