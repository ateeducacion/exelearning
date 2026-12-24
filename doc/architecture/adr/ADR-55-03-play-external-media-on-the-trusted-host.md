---
id: ADR-55-03
title: "Play external media on the trusted host of an isolated document"
status: Proposed
date: 2026-12-14
tracking_issue: 55
deciders:
  - "@erseco"
reviewers: []
related:
  prs: [55, 2199, 2620]
  changes: [55-browser-preview-isolation]
  adrs: [ADR-55-01, ADR-55-02]
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Claude Code and Codex"
  model: "claude-fable-5-2 and GPT-6"
---

# ADR-55-03: Play external media on the trusted host of an isolated document

## Context

A nested provider inherits the isolation of its ancestors. YouTube, Vimeo
and interactive questions need reliable player state without granting the
lesson a host origin or access to the editor.

## Problem

The host needs to place a video in the lesson, honor the provider policy,
mediate external links and remove players after navigation. Doing this
separately in every plugin produced different behavior on removal and replay.

## Decision drivers

Keep controls and captions usable, avoid a second player bar and preserve
the isolation of the package, editing session and Moodle gradebook.

## Options considered

- Loading providers only inside the sandbox leaves some unable to play.
- Duplicating a player in each plugin makes positioning and cleanup drift.
- A shared host and child can manage presentation without knowing the
  platform session or storage backend.

## Evidence

With the previous WordPress adapter, listener counts grew when frames were
removed and reinserted. The new observer released listeners on removal.
The Moodle panel needed a way to dismiss playback and replay it without
disconnecting the view. Scripted players reproduced both cases and checked
positioning during scroll, resize and fullscreen. The real YouTube player
paused for a question in the panel and in detached Electron.

## Decision

Maintain the TypeScript sources in `src/shared/external-media/`. The child
identifies slots and reports geometry. The host checks the sending frame,
message version, playback identity and provider before acting. Rebuild
provider URLs from the registry. Keep the provider outside the opaque frame
and clip it to the slot. Normal inline playback uses the provider controls.
Failure and separate panels can offer a link and dismissal.

A video an iDevice drives plays in the iDevice's own video area when the
host places videos in the frame and both sides have `inline-slot-v2`. The
child reports the whole placement each time: the rectangle, the part that
scrolling leaves in view, what the page paints over it, whether it is hidden
and whether a see-through layer must keep the pointer off the player. The
host cuts the player to that and promotes it over a course frame that is the
fullscreen element. The panel and the floating box remain the fallback for an
older side, a missing element and a frame without inline playback.

Use `attach` for a known frame and `observe` for collections of trusted
wrappers. `close` dismisses playback. `detach` releases the host. A separate
link port requires recent activation and frame focus for a credential-free
HTTP(S) URL. The local page channel carries project files only. Moodle
retains a separate SCORM bridge and confirms saves through its own server.

Distribute the paired scripts, manifest and generated verifier from one
build. Protocol 1 identifies the wire format. Runtime 1.2.0-rc.2 adds the
`viewer-lifecycle-v1` capability. Runtime 1.2.0-rc.3 adds `inline-slot-v2`,
advertised exactly when `inline-slot-v1` is: more fields of `place`, the
`load` command, and optional fields of `open` and `ready`, none of them sent
to a side that did not advertise it. Consumers verify the pinned build hash,
including capabilities and file digests.

## Consequences

The same host code serves installed plugins and detached editor windows.
No additional service or JavaScript package manager is required on a
production host. Adapters keep their authorization, markup and storage.

A driven video in the page differs from the same course without the sandbox
in ways that are accepted. The vendoring guide lists them under "What differs
from the same course without the sandbox"
(`doc/development/external-media-vendoring.md`).

## Risks

A provider can deny playback or require another gesture. In the packaged
macOS test the Vimeo clip buffered without advancing on both builds.
Simulated provider success cannot establish live provider availability.

## Validation

Use `src/shared/external-media/*.spec.ts`, `preview-opaque-interactive-video.spec.ts`
and `test/e2e/electron/preview-external-media.spec.ts`. Verify an installed
plugin with two frames and exercise removal, reinsertion and playback again.

## Follow-up work

Retest live providers before release, particularly protected Vimeo streams.

## References

- [Viewer API, release checks and Nextcloud example](../../development/external-media-vendoring.md)
- [Local transport](ADR-55-02-serve-the-isolated-preview-by-runtime-transport.md)
- `public/app/workarea/interface/elements/preview/previewExternalMedia.js`
