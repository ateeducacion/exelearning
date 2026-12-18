# External media in isolated content

How a page that does not trust an eXeLearning package still shows the external video the
package embeds, and how a host plugin uses the code that does it without carrying a copy of
its source. It applies to anything that frames a package without an origin: the host
plugins, and eXeLearning's own isolated preview. The decision is
[ADR-55-03](../architecture/adr/ADR-55-03-play-external-media-on-the-trusted-host.md).

## How it works

A package framed with `sandbox` and without `allow-same-origin` cannot read the host's
cookies, storage or DOM. A provider's player does not work in there either, because the
sandbox reaches every frame the package creates. Two scripts cooperate instead:

- The **child** runs inside the package and acts only in a sandboxed document. It replaces
  each external `<iframe>` with a box of the same size and a button. It also gives the
  document an in-memory `localStorage` and `sessionStorage` where reading the real ones
  throws. Each document gets a fresh store. A probe that tests only whether a write
  succeeds (including the corpus `script-isolation` case) may report exposure. Check
  that a value from the editor cannot be read in the course, and that writes never
  reach the editor, a new tab or the next page.
- The **host** runs on the trusted page. When the learner presses the button, the child
  asks over a private `MessageChannel`. The host checks its policy, builds the address
  from the provider registry and mounts a single player. It can put ordinary videos in
  their original slots and keep a separate panel for iDevices with questions.

What a host should not undo:

- **The host owns the clip.** An inline player stays in a sibling of the package frame.
  Only the frame defines the clip. A package can move the player inside that area using
  the current playback ID. The host rejects invalid coordinates and ignores stale IDs.
  Unrelated URLs, driven videos and old packages use the panel or the floating fallback.
- **The host decides what is shown**, and the link to a provider's own page is the host's
  to offer. For a registry provider the box in the package names the
  provider and shows the link itself only when no host answers. Link mediation
  uses its own port and a user activation check.
- **Players are driven by raw `postMessage`**, never by a provider SDK, in a frame whose
  `sandbox`, `allow` and `referrerpolicy` are fixed by the family. The *package's* sandbox
  is the host's own and is not touched.
- **Documents are never shown by the host.** A PDF stays a link in the content.
- **Content that is not sandboxed is left as authored**, including a package opened from
  `file://`.

## Compatibility and placement

Copy the host, child, manifest and verifier together. Pin the expected build hash from the
producer in the consuming build. The protocol number identifies the wire format. It cannot
identify a particular release. The verifier checks the pair of published filenames and
protocol before reading either script.

Runtime 1.2.0-rc.2 adds `viewer-lifecycle-v1` to the host API without changing wire
protocol 1. The build hash now covers both versions, capabilities and the file records.
Regenerate the verifier with the bundles from `scripts/external-media/dist-verifier.mjs`.
The manifest lists `inline-slot-v1` when the build supports placement. The host advertises
it in `welcome` only for a frame with inline playback enabled. A child connected to an
older host or a host without that capability opens the existing panel and skips layout
observation. Capability flags affect presentation only. The host still checks the exact
window, the current channel, the provider, the playback ID and the bounds of each rectangle.

The public viewer uses the same scripts in its compatible CSP profile. It enables only
registry providers in the host and grants no grading API. The strict profile receives
neither script, so a host player cannot sidestep its frame restrictions. The response CSP
and the sandbox on the package iframe continue to apply independently.

## The Interactive Video iDevice

For an isolated YouTube activity, the child supplies the player methods
(`playVideo`, `pauseVideo`, `seekTo` and `getCurrentTime`) and forwards
ready, state and error events. The iDevice owns the questions, timing, scoring
and LMS reporting. It reuses the available player. Older exported scripts
may request the YouTube API a second time. Re-export those packages.

Other external providers can display an ordinary embed with a notice if the
questions cannot run. A local video plays inside the course.

## What to vendor

Copy the whole `public/app/common/exe_external_media/dist/` directory:

| File | What it is |
|---|---|
| `exe-external-media-child.min.js` | Runs **inside the package**. |
| `exe-external-media-host.min.js` | Runs **on the trusted page**. |
| `exe-external-media.manifest.json` | `libraryVersion`, `protocolVersion`, a `sha256` and byte count per artifact, and a `buildHash` over that list. |
| `verify.mjs` | The checker below. |

**Never load the host bundle inside content, or the child bundle on the host page.** The
split is the privilege boundary. The family is dual-licensed
`AGPL-3.0-or-later OR GPL-3.0-or-later`, so the same bytes can live in eXeLearning and in a
GPL-3.0 plugin; list them in the plugin's third-party declaration (Moodle:
`thirdpartylibs.xml`).

```bash
node path/to/exe_external_media/verify.mjs path/to/exe_external_media --build-hash <hash>
```

Run the verifier at build time with the expected hash from a reviewed upstream revision.
Without that pin it checks only internal consistency. Keep the four files together.
Administrators install the resulting plugin ZIP without a JavaScript toolchain.

From the matching eXeLearning checkout, compare a plugin's four files with a fresh build,
including the verifier itself. Set `PLAYER_DIR` to the absolute path of the plugin's player.

```bash
bun scripts/build-external-media.ts --check --out "$PLAYER_DIR"
```

Keep the publication copy independent of the optional embedded editor. They can share
a build hash while the editor lacks local preview support. Check the editor's entry
points and player separately when assembling the plugin.

## Loading them

The host does **not** start itself. Attach it to the package frame before the frame loads:

```html
<div id="media"></div>
<iframe id="package" sandbox="allow-scripts allow-forms" src="…"></iframe>
<script src=".../exe-external-media-host.min.js"></script>
<script>
  const attached = window.exeExternalMediaHost.attach(document.getElementById('package'), {
      panel: document.getElementById('media'),
      inline: true,
      policy: { strict: true, allowlist: ['www.youtube-nocookie.com', 'player.vimeo.com'] },
      strings: { Close: 'Cerrar' },
  });
  // attached.close() stops playback while preserving the activity's channel.
  // attached.detach() releases the host when the frame goes away.
</script>
```

For a collection of packages, a host such as Nextcloud can render a wrapper with
`data-course` and supply the authorised file URL in its direct child iframe. Set the
sandbox before navigation and apply a sandbox policy to active responses even on direct
access. After loading the host script, register only these frames.

```js
const courses = window.exeExternalMediaHost.observe('[data-course] > iframe[sandbox]');
// Call courses.detach() when the containing view is destroyed.
```

The observer uses inline playback and a strict registry policy. It requires `allow-scripts`
and accepts only forms, downloads and presentation in addition. It releases removed frames,
including a window replaced on reinsertion. Use a single owner per frame. Repeating the
same selector or attaching the same frame returns the existing handle. For custom policy
or component lifetimes use `attach` directly. Keep authorization, storage and any grading
API in the host.

For an opaque frame without popup permission, the host also offers a port for
web links. The child forwards a trusted click on `target="_blank"` or a Ctrl/Command
click. Treat every message as untrusted. The host checks frame focus and transient
user activation and accepts only HTTP(S) URLs without credentials. It opens them with
`noopener,noreferrer`. Activation indicates a recent gesture, not approval of a
particular URL. A package cannot call `window.open` directly.

| Option | Meaning |
|---|---|
| `panel` | Where the panel is mounted. While something is shown it carries `data-exe-media-open="true"`. |
| `inline` | Set to `true` for in-place playback with the provider's controls. The watch link and close button appear if playback fails. Escape on the focused panel returns to the course. Defaults to the separate panel. |
| `policy.strict` | Only registry providers are shown. Without it, any `https` page on an unrelated site is shown too. |
| `policy.allowlist` | With `strict`, the embed hostnames that remain allowed. Omitted, every registry provider is. |
| `strings` | Translations keyed by the bundle's English text: `Video player`, `Close`, `Close video`, `Play video`, `Open in a new window`, `This content cannot be shown here.` and `The browser paused the video. Press Play to continue.` |

Whatever the policy, the host refuses an address on its own site or a related one, an IP
or local address, anything that is not `https`, and anything carrying credentials. For a
registry provider it loads the canonical embed URL rebuilt from the id
(`youtube-nocookie.com` for YouTube); of what the author wrote, only a start time is kept.

The child **does** start itself. Add it to every HTML page of the package you serve, first
in `<head>`, so the scripts after it find working storage:

```html
<script src=".../exe-external-media-child.min.js"></script>
```

An export does not carry it: whoever frames the package supplies both halves from the same
build. Its texts come from the package's own `$exe_i18n`, with English as the fallback.
With nobody to answer, a pressed button gives up after three seconds, says so, and leaves
the link.

A script cannot stop the browser asking for a frame that is already in the HTML. A host
that has the page as text moves the address of each provider frame from `src` to
`data-exe-embed-src` before serving it; `window.exeExternalMediaHost.deferProviderFrames(html)`
does that, and touches no other frame. A `frame-src` policy stops the request too, but
refuses every other embed (H5P, GeoGebra, maps) with it.

## For iDevice authors

```js
const media = await window.exeExternalMediaChild?.media.openMedia({
    provider: 'youtube', videoId: 'aqz-KE-bpKQ', start: 12, autoplay: true,
});
if (!media) { /* no host: offer the link */ }
media.on('timeupdate', ({ currentTime }) => { /* … */ });
media.on('error', ({ code, fatal }) => { /* blocked, unsupported_provider, no_response, play_blocked, or the provider's own code */ });
media.on('closed', () => { /* the learner closed the panel */ });
media.pause();
```

Commands are `open`, `play`, `pause`, `seek` and `close`; events are `ready`, `play`,
`pause`, `ended`, `timeupdate`, `error` and `closed`. Only YouTube and Vimeo can be driven
(`media/provider-dialects.ts`); asking to drive another provider is refused with
`unsupported_provider`.

## When core changes

1. Core rebuilds with `bun run bundle:external-media`
   (`bun run bundle:external-media -- --check` verifies the committed files and the
   manifest; `scripts/external-media/committed-dist.spec.ts` does the same in
   `make test-unit`) and publishes the new `buildHash`.
2. The plugin re-vendors `dist/` and updates its pinned hash in one commit.

**Do not patch a vendored file.** Fix it in core.

The sources are in `src/shared/external-media/` (`providers/` the registry, `protocol/` the
messages, `child/` and `host/` the two sides, `media/` the channel, panel and player), the
build in `scripts/build-external-media.ts` and `scripts/external-media/`, and
`test/e2e/playwright/specs/external-media-artifacts.spec.ts` runs the built artifacts in a
real engine.
