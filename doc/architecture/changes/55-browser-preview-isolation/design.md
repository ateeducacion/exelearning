---
tracking_issue: 55
title: "Browser preview isolation across editors and published packages"
status: draft
date: 2026-12-17
authors: ["https://github.com/ateeducacion/exelearning/pull/55"]
reviewers: []
implementation_prs: [55]
related_adrs: [ADR-55-01, ADR-55-02, ADR-55-03]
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
| Browser preview | Send the referenced files over a one-use channel. Reuse existing audio and video blobs. | Seek in a large video, detach, close the panel and keep playing. |
| Host media player | Clip the provider frame to the content slot. Validate player actions and external links. | Scroll and resize the detached tab. Check that controls stay with the video and the editor cannot be reached. |
| Publishing host | Apply the sandbox to the frame and to direct document responses. Own permissions and grade updates. | Open the package and its document URL separately. Verify storage markers in the parent and submit a scored activity in Moodle. |

The [preview contract](../../../development/preview-architecture.md) describes the
[trust boundary](../../adr/ADR-55-01-isolate-author-and-theme-scripts-in-browser-previews.md),
[transports](../../adr/ADR-55-02-serve-the-isolated-preview-by-runtime-transport.md)
and [player](../../adr/ADR-55-03-play-external-media-on-the-trusted-host.md).

[Moodle](https://github.com/ateeducacion/moodle-mod_exelearning/pull/1) and
[WordPress](https://github.com/ateeducacion/wp-exelearning/pull/1) pin the same player.
Both plugins embed the [archive and response helpers](https://github.com/ateeducacion/exelearning-content-delivery/tree/a546f8ce35143ecff3b2d3c6be939f8d73f02844)
under separate PHP namespaces. The browser preview does not require either plugin.
