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
  throws. It lasts as long as the frame: the progress report reads on one page what
  other pages stored, so it is also kept in the name of the window, after the first
  line, which belongs to the host (Moodle keeps the SCORM attempt there). A host that
  changes page by replacing the frame element starts an empty one. Whatever document is
  loaded in the frame can read it. A probe that tests only whether a write
  succeeds (including the corpus `script-isolation` case) may report exposure. Check
  that a value from the editor cannot be read in the course, and that writes never
  reach the editor or a new tab.
- The **host** runs on the trusted page. When the learner presses the button, the child
  asks over a private `MessageChannel`. The host checks its policy, builds the address
  from the provider registry and mounts a single player. It puts the player where the
  package has a place for it: an ordinary embed in its box, and a video an iDevice drives
  in the iDevice's own video area. A separate panel, or a floating box, is the fallback.

What a host should not undo:

- **The host owns the clip.** An inline player stays in a sibling of the package frame.
  Only the frame defines the clip. A package can move the player inside that area using
  the current playback ID: it says where the element is, which part of it scrolling leaves
  in view, what the page paints over it, whether it is hidden, and whether a see-through
  layer of the page must keep the pointer and the keyboard off the player. The host rejects
  invalid coordinates and ignores stale IDs. Unrelated URLs, an element that is not in the
  document, a frame the host was not asked to place videos in, and a package or a host from
  before `inline-slot-v2` use the panel or the floating fallback.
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

Runtime 1.2.0-rc.3 adds `inline-slot-v2`, again on wire protocol 1. The manifest lists it
beside `inline-slot-v1`, and a host advertises it exactly when it advertises
`inline-slot-v1`. Everything it covers is additive:

| Message | What `inline-slot-v2` adds |
|---|---|
| `open` | For a registry provider, never with `url`: `slot` whether or not the open is `passive`, or `hidden: true` with no slot for an element that has no box yet. `controls: false` asks for the picture without the provider's controls (YouTube `controls=0`, `disablekb=1`), honoured only in the content's own place. `player` is the Dailymotion player an address named. |
| `place` | The whole state every time: `slot` (required unless `hidden`), `clip` (the part of the slot left in view), `holes` (at most 8 rectangles the page paints over the slot), `hidden` (no picture, playback goes on) and `through` (pointer and keyboard must not reach the player). Absent means shown, the whole slot, no holes, a player that takes the pointer. |
| `load` | `{ playbackId, videoId, start? }` puts another video of the same provider in the player that is mounted, for the active playback only. YouTube only. One that arrives before the player is ready is kept, the last one asked for, and loaded when it is. No `timeupdate` is sent until the loaded video plays. |
| `ready` | `inline: true` when the player is in the place that was asked for. |

A child sends none of this to a host that did not advertise the capability, and a host that
receives none of it behaves as before, so a new child with an older host and an older child
with a new host both keep the previous behaviour: an iDevice's video in the panel or the
floating box, an ordinary embed in its box. The one exception is a Dailymotion address the
older registry did not read (`dai.ly/{id}`, `geo.dailymotion.com/player.html?video={id}`):
a new child asks an older host for it by provider and id, where an older child asked by
URL. An address that names a player (`geo.dailymotion.com/player/{player}.html?video={id}`)
still goes to an older host by URL.

The public viewer uses both scripts for links in both CSP profiles and grants
no grading API. The compatible profile admits registry providers. The strict
profile supplies an empty provider allowlist. The response CSP and the
sandbox on the package iframe continue to apply independently.

## The Interactive Video iDevice

For an isolated YouTube activity, the child supplies the player methods
(`playVideo`, `pauseVideo`, `seekTo` and `getCurrentTime`) and forwards
ready, state and error events. The iDevice owns the questions, timing, scoring
and LMS reporting. Question games can load a clip by ID, pause it before
playback starts and mute or unmute it during the question. A new request
replaces the active player. Older exported scripts
may request the YouTube API a second time. Re-export those packages.

The same applies to the question games that play YouTube (quick questions and its
video and multiple-choice forms, guess, map and trivial). With a host that advertises
`inline-slot-v2`, the video plays in the element the iDevice gave the player, at the size
the iDevice's own style sheet gives it:

- The player is opened hidden when its element has no box yet, and shown when the iDevice
  shows the element. It is hidden again, still playing, when the iDevice hides the element
  or covers the whole of it (a list of results, the game-over panel, a sound-only stretch).
- What the page paints over part of the video, such as the close button of an introduction
  video, is cut out of the player, so it shows and takes the click.
- A see-through layer over the video, such as the layer a game uses to keep the learner off
  the provider's controls, keeps the pointer and the keyboard off the player. The click lands
  on the course, as it does without the sandbox.
- The player follows the element when the page scrolls or the layout changes, and is clipped
  by the containers that clip the element.
- The next video of a game is loaded into the player that is mounted.
- When the iDevice puts its game in fullscreen, the player is shown over the fullscreen frame.
- A fatal embedding error closes the player, and what the iDevice shows in its place is seen.

Where the host cannot place it (see [How it works](#how-it-works)), the video plays in the
panel or in the floating box, and the content says that the video plays beside the page.

Other external providers can display an ordinary embed with a notice if the
questions cannot run. A local video plays inside the course.

### What differs from the same course without the sandbox

These are accepted, and a host should not try to undo them:

- The cut is a rectangle. The rounded corners a game gives its video area are square.
- When a YouTube video ends, the last frame stays, paused, in place of YouTube's end screen.
- The player's area is dark while the provider loads.
- The wheel over a player that takes the pointer scrolls the viewer page, not the course.
- In the course's own fullscreen the player is painted over the frame and cannot be clicked,
  so the provider's controls are out of reach there. If the browser refuses to start the
  video, fullscreen is left so that the host's Play control can be pressed.
- A course can keep a provider video sounding with nothing of it in view, by placing it
  hidden or outside the frame.
- With the keyboard, the controls of a driven player come after the course frame in tab
  order, not at the place of the video in the content. The player of an embed the learner
  started with its Play button takes focus when it opens. Closed with Escape, it gives focus
  back to the course frame, not to that button: the next Tab goes on from the control after
  the button in Chrome and Firefox, and from the top of the page in Safari.
- The viewer plays one provider video at a time. A second game on the page, the next embed
  or another video question takes the player. The area of the video before it is left with
  a Play button, and its game goes on, clock included, until that button is pressed.
- The player is hidden whole while the page paints something over the middle of the part of
  the video that is in view: a menu that covers half of it hides all of it. What is painted
  over another part is cut out, up to eight things. Something under 24 px across or down
  can be missed, and is then covered.
- An embed that the page hides while it plays (a closed accordion section, another tab, a
  carousel slide) is closed, and starts again from the beginning when it is shown and its
  Play button is pressed. A video an activity drives is hidden and kept.
- The box of an embed keeps the width the author gave the frame inside a container that
  takes its width from what is in it (a table cell, an inline block, a float), where a
  frame would shrink with the column. Elsewhere it shrinks as the frame does.
- The box of a YouTube frame written with no size is 200 px high, the smallest player
  YouTube shows its controls in, where the frame itself would be 150 px.
- A frame that a script of the course writes after the page has loaded (a lightbox, a
  hotspot) is replaced as soon as it is in the page, which is after the browser has asked
  for it. The provider receives that one request from the course, which the sandbox leaves
  without effect, before the request of the player the host mounts.
- With an older host, or in a frame the host does not place videos in, the floating box is
  fixed to the bottom right corner of the window and can cover part of an activity, such as
  the answer field of a game, until the learner closes it.
- A script's `window.open` opens an `http(s)`, `mailto:` or `tel:` address and nothing else.
  Called with the address of a page of the course, or with none, it opens no window.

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

With `inline`, the player is an element of the host page, placed after the package frame in
the same parent and laid over the frame's content box. The host follows the frame on every
animation frame: where it is, its border and padding, a transform of its own, a
`position: fixed` frame, and its `visibility`, `opacity` and `z-index`. The `z-index` is
taken only where it applies to the frame: one that is positioned, or an item of a flex or
grid container. A fixed frame is followed when its own transform moves it, not when it
scales or turns it, and a `translate` given in percent to a frame with a border or padding
is followed to within that share of them. One thing is the page's to do: give a `z-index` to
anything that must show over the course, such as a sticky header or a menu that opens over
it. The player comes after the frame in the page, so a positioned element with no `z-index`
that comes before it is painted under the player.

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

The child forwards trusted external, new-window, mail and phone links to
the viewer. The host checks frame focus and transient user activation and
allows HTTP(S), `mailto:` and `tel:` without credentials. New windows use
`noopener,noreferrer`. The package cannot open a popup directly: a `window.open` call of
one of its scripts is passed to the viewer as a link is, under the same checks, and returns
`null`.

A host with an original ELPX download can pass a function as the second
argument of `observe`, or as `download` on `attach`. It returns the enabled
button for that frame, or `null`. Only a host that offers a button replaces
the exporter's download. The host rechecks the button on each request.
The content supplies neither a file URL nor an attachment identifier.

Local readers keep temporary course storage on the active page's private
channel. HTTP exports hand it to the next page on an ordinary course
link via a suffix of `window.name`, consumed at startup. The frame name
is readable by content in that frame. Keep host credentials and sensitive
data out of course storage. Reloads, scripted HTTP navigations and writes
during `pagehide` are not persistent storage.

| Option | Meaning |
|---|---|
| `panel` | Where the panel is mounted. While something is shown it carries `data-exe-media-open="true"`. |
| `inline` | Set to `true` for in-place playback: an ordinary embed in its box with the provider's controls, a video an iDevice drives in the iDevice's video area. The watch link and close button appear if playback fails. When the browser refuses to start a video an iDevice drives, the host draws its own Play control over it. Escape on the focused panel returns to the course. Defaults to the separate panel. |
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

Commands are `open`, `play`, `pause`, `seek`, `mute`, `unmute`, `place`, `load` and `close`;
events are `ready`, `play`, `pause`, `ended`, `timeupdate`, `error` and `closed`. Only
YouTube and Vimeo can be driven (`media/provider-dialects.ts`); asking to drive another
provider is refused with `unsupported_provider`.

To play the video in the page, pass the element it belongs in:

```js
const media = await window.exeExternalMediaChild?.media.openMedia({
    provider: 'youtube', videoId: 'aqz-KE-bpKQ', autoplay: true, controls: false,
    element: document.getElementById('my-video-area'),
});
media.on('ready', () => { if (!media.inline) { /* it plays beside the page: say so */ } });
if (!media.load('M7lc1UVf-VE', 30)) { /* this host cannot: open it instead */ }
```

The child measures the element and keeps the host told of it for as long as the playback
lasts, so the iDevice only shows, hides, moves and covers its own element. The element may
be hidden when the video is opened. `media.inline` is false when the host put the player
somewhere else. `media.load` returns false when the host does not take `load` or nothing
is open, and the video has to be opened instead; true says the command was sent, and only a
YouTube player acts on it. Code written against the YouTube IFrame API needs none of this: the child's
`YT.Player` does it with the element it is given.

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
