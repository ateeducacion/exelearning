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

Author content that is not trusted is framed sandboxed and without `allow-same-origin`: in
the editor's isolated preview
([ADR-55-02](ADR-55-02-serve-the-isolated-preview-by-runtime-transport.md)) and by the
host plugins that publish packages. A sandbox reaches into every frame nested in the
document, so a provider's player embedded there has no origin of its own and does not play.
A tab opened from the document is sandboxed as well unless the host allows otherwise, and a
provider's page refuses to load in one. The Interactive Video iDevice goes further: its
script waits for YouTube's IFrame API and drives the player that API returns.

## Problem

How does an isolated document show the external video its author embedded, and let an
iDevice drive it, without weakening the document's sandbox and with one implementation for
eXeLearning and every host that frames its packages?

## Decision drivers

- The sandbox of the content is never weakened to make a provider work.
- The trusted page decides what it shows; the content cannot make it load an address.
- No third-party script on the trusted page or in the editor.
- One implementation, distributed as bytes a host can verify.
- Content that is not sandboxed stays exactly as authored, and released exports keep working.

## Options considered

- **Give the content frame `allow-same-origin`.** Rejected: it removes the boundary.
- **Stop the frame requests with a `frame-src` policy.** Rejected as the mechanism: it also
  refuses the frames authors legitimately use (H5P, GeoGebra, maps).
- **Let content position an element on the host page.** Rejected. Only the trusted host
  measures the frame and clips the player to its content box.
- **A generic "open this URL" message, or a provider SDK on the host.** Rejected: the first
  is an opener for arbitrary addresses, the second runs third-party script with the host's
  origin.
- **A child in the content and a host on the trusted page.** Chosen.

## Evidence

- `src/shared/external-media/` and its specs; `scripts/build-external-media.ts` builds the
  two artifacts and `scripts/external-media/committed-dist.spec.ts` fails when the committed
  copy is not what the sources build.
- `test/e2e/playwright/specs/external-media-artifacts.spec.ts` runs the built artifacts in
  a browser: unsandboxed content keeps its embeds, sandboxed content asks nobody for
  anything until the button is pressed.
- `preview-opaque-external-media.spec.ts` shows an embed in the isolated preview with no
  request to the provider before the button is pressed;
  `preview-opaque-interactive-video.spec.ts` shows the released Interactive Video iDevice
  asking its question at its second and pausing the host's player.
- `public/files/perm/idevices/base/interactive-video/export/interactive-video.js` uses four
  calls of YouTube's API (`playVideo`, `pauseVideo`, `seekTo`, `getCurrentTime`) and three
  events.

## Decision

**Two scripts, split at the privilege boundary.** The *child* runs inside the content and
acts only in a sandboxed document. It replaces each external `<iframe>` with a box of the
same size and a button. The *host* runs on the trusted page, attached to the one content
frame that page names. With `inline: true`, an ordinary provider video plays in its
original slot. The player is a sibling of the sandboxed document and stays mounted as
the user scrolls. A host-owned clip, sized from the frame, limits both paint and input.
Only finite, bounded CSS pixel coordinates inside that clip are applied to the player.
The package cannot set a host style, choose a host element or place the player over
the editor toolbar. A driven iDevice needs space for questions and keeps its separate
panel. Older hosts and packages keep that layout too.

**Protocol v1.** The child announces itself with a `hello`; the host accepts it only from
the content window it was attached to, by identity, and answers with a private
`MessageChannel` port. Over it the content sends `open`, `play`, `pause`, `seek` and `close`
and hears `ready`, `play`, `pause`, `ended`, `timeupdate`, `error` and `closed`. Unknown
messages are dropped. An optional `slot` on a passive provider `open` and subsequent
`place` messages share its playback ID. Other messages cannot move the player.
If no host answers within three seconds the caller is told so.

**The provider registry is the policy.** `providers/registry.ts` is the one definition of
each provider's hosts, id shape, canonical embed URL and watch URL. For a known provider the
content names a provider and an id, and the host rebuilds the address (YouTube on
`youtube-nocookie.com`); of what the author wrote, only a start time is kept. Any other
address is shown only by a host that did not choose `strict`, and never on its own site or
a related one, an IP or local name, with credentials, or over anything but `https`. The
editor attaches the host with `strict`. Documents are never shown by the host.

**The player frame.** It carries a fixed `sandbox` (`PLAYER_SANDBOX`), `allow` list and
`referrerpolicy="strict-origin-when-cross-origin"`, and is driven by raw `postMessage`
dialects, which exist for YouTube and Vimeo; other providers are shown and not driven.

**No request before the learner acts.** A host that holds the document as text calls
`deferProviderFrames(html)` before serving it: the address of a registry provider's frame
moves from `src` to `data-exe-embed-src`, which no browser requests and the child reads.
Every other frame (H5P, GeoGebra, maps, the package's own pages) is untouched.

**Player controls and links.** Inline playback uses the provider's controls without an
extra link or close bar. The separate panel can include its own controls. An independent
link channel in `src/shared/external-media/links.ts` lets the host handle ordinary web
links. The host checks frame focus and transient user activation and accepts only HTTP(S)
URLs without credentials. A new tab has no opener. Activation alone cannot prove intent.

**The released Interactive Video iDevice, unchanged.** On a sandboxed page whose
interactive video is a YouTube one, `child/legacy-youtube.ts` stands in for YouTube's API
with those four calls and three events over the host's player. Questions, timing, scoring
and LMS reporting remain the iDevice's own. Limits: the released script still requests
`https://www.youtube.com/iframe_api` once as it starts; a video of another provider
(Mediateca) is offered as an ordinary embed with a note that its questions cannot be shown;
a local video plays in the content as before.

**Web storage.** Reading `localStorage` in a sandboxed document throws, and eXeLearning's
export scripts read it as they load. `child/storage.ts` gives such a document an in-memory
one for the life of the page and leaves a readable storage alone.

**Distribution.** `bun run bundle:external-media` writes the two artifacts and a manifest
(`libraryVersion`, `protocolVersion`, `buildHash`, `files`) to
`public/app/common/exe_external_media/dist/`, with a dependency-free verifier. Host plugins
vendor the directory byte for byte and pin the `buildHash`. The family is dual-licensed
`AGPL-3.0-or-later OR GPL-3.0-or-later` so the same bytes can ship in both.

## Consequences

### Positive

- External video and the released Interactive Video iDevice work in isolated content with
  the content's sandbox intact.
- One provider policy for the editor and every host.

### Negative

- Scrolling or resizing the page requires updating the active player position across a message port.
- Each host has to add the child to the pages it serves and attach the host.

### Neutral

- An export carries neither script. Unsandboxed content behaves as before.
- The interactive-video refactor of PR #2147 is not part of this; it can ask for its player
  over the same channel with `media.openMedia()`.

## Risks

- A provider that changes its `postMessage` dialect stops being driven until the dialect is
  updated; the player is still shown.
- The editor's inline-embed host list (`public/app/utils/trustedEmbedHosts.js`) is a copy
  of the registry's hosts, held equal by a test, because unbundled editor modules cannot
  import TypeScript.

## Validation

- `bun test src/shared/external-media scripts/external-media`.
- The three end-to-end specs above, and `test/e2e/electron/preview-external-media.spec.ts`
  for the desktop app.

## Follow-up work

- Remove the `iframe_api` request in the iDevice itself when it next changes.

## References

- `src/shared/external-media/`, `public/app/common/exe_external_media/dist/`,
  `public/app/workarea/interface/elements/preview/previewExternalMedia.js`
- [External media in isolated content](../../development/external-media-vendoring.md)
