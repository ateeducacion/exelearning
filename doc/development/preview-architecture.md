# Preview architecture and trust boundary

The editor preview renders two trust levels: the **official** runtime (themes, libraries,
MathJax, iDevice runtimes) and **author-controlled** content (HTML fields, component
properties, custom head, footer and CSS, imported `.elp`/`.elpx` projects). The official
runtime must keep working; author active content must not reach the editor's DOM, storage
or session.

The preview is therefore **filtered by default** and, when the user explicitly allows
author scripts, **isolated in an opaque origin**. The decisions are recorded in:

- [ADR-9999-01](../architecture/adr/ADR-9999-01-filter-the-preview-by-default-and-isolate-enabled-author-content.md):
  the trust boundary, activation and revocation;
- [ADR-9999-02](../architecture/adr/ADR-9999-02-serve-the-isolated-preview-by-runtime-transport.md):
  the transport each runtime uses;
- [ADR-9999-03](../architecture/adr/ADR-9999-03-play-external-media-on-the-trusted-host.md):
  external video in an isolated document.

## Transports

The runtime chooses the transport, never the content, and there is no fallback between
rows: an isolating transport that cannot be established leaves the preview filtered and
tells the user. No row runs author code with the editor's origin.

| Runtime | Default | After the user allows author scripts |
|---|---|---|
| Web / server | Service Worker, filtered | Snapshot on eXe's capability URL (`self-hosted-opaque`) |
| Embedded in an LMS/CMS | Service Worker, filtered | Snapshot on the **host's** capability routes (`embedded-opaque`) |
| Static bundle / PWA | Service Worker, filtered | One inlined document loaded through `srcdoc` (`srcdoc-opaque`) |
| Electron | Service Worker, filtered | Snapshot on `preview://{id}`, served by the main process (`electron-opaque`) |
| Electron, preload without the bridge | Service Worker, filtered | Refused (`electron-blocked`) |

`resolvePreviewTransport()` in `public/app/utils/previewContentPolicy.js` is the one place
that decides. Every enabled transport frames the document with the same sandbox, which
never includes `allow-same-origin`; `src/shared/security/previewSandbox.ts` owns the token
list.

The preview frames carry `referrerpolicy="no-referrer"`, and the isolated preview opens in
a new tab with `noreferrer`: the document is not told the editor's address, where a host
may keep a secret of its own (Moodle's embedded editor has its session key there).

The choice applies to a refresh already running: a snapshot that finishes publishing after
the author blocked scripts, or after the grant was revoked, is disposed of without being
shown, and the preview renders again as filtered.

## States

```mermaid
stateDiagram-v2
    [*] --> filtered
    filtered --> opaque_enabled: user allows author scripts
    filtered --> filtered: refused (electron-blocked, or the transport fails)
    opaque_enabled --> filtered: disable / revoke / project replaced / session end
```

The grant belongs to one project in one editor session. It survives the author's own
edits, undo and redo. A collaborator's update, a file import or any update that cannot be
identified revokes it, so nobody else can add a script behind an existing grant. Leaving
`opaque-enabled` disposes the snapshot, or removes the `srcdoc` attribute so the author
code stops at once.

The policy for same-origin surfaces (`createPreviewContentPolicy()`: Service Worker
preview, inlined fallback, print preview) takes no input and is always filtered. The grant
switches the transport; it never loosens what a same-origin document is built with.

## What the default filter removes

Only **active** content in author-controlled fields: scripts, inline `on*` handlers,
`javascript:` and active `data:` URLs, `srcdoc`, `base`, `meta refresh`, HTML imports,
`form action`, SVG scripts and handlers, and active XML processing instructions. Official
scripts, themes, MathJax and iDevice runtimes are never filtered.

`<object>` and `<embed>` are decided per element: a PDF or media resource is kept, one that
loads a scriptable document (HTML, XHTML, SVG, XML, a dangerous scheme, an active `data:`
URL) is removed, as is an untyped one with an unknown resource. `<applet>` is always
removed. An iframe of a known video provider (`public/app/utils/trustedEmbedHosts.js`)
keeps a cross-origin sandbox and plays inline.

`PreviewDocumentAdapter` applies the filter to a clone; a metadata field it has not
classified is treated as author HTML. No preview path changes the Yjs document, stored
project data or saved exports.

## Enabling

```mermaid
sequenceDiagram
    participant U as User
    participant P as PreviewPanel
    participant T as Transport
    participant F as iframe (opaque origin)

    U->>P: allow author scripts (dialog, Cancel focused)
    P->>P: generate with the report-only policy (author bytes intact)
    P->>P: add the external-media child, set provider frames aside, attach the media host
    P->>T: hand over the snapshot
    T-->>P: where it is served
    P->>F: sandbox without allow-same-origin, then load
    Note over F: cannot reach the editor's DOM, cookies or storage
```

`T` is `EmbeddedPreviewSnapshot` against eXe's own routes or the embedding host's,
`ElectronPreviewSnapshot` over the preload bridge, or the panel's own inlining for
`srcdoc`.

## Serving contract (capability route)

`POST /api/preview-snapshot` (authenticated; a request marked `Sec-Fetch-Site: cross-site`
is refused) creates or replaces a snapshot from a ZIP and returns
`{ previewId, previewUrl }`; `DELETE /api/preview-snapshot/{previewId}` removes it.

`GET /preview-snapshot/{previewId}/{path}` is authless and cookieless: the unguessable id
and its lifetime are the whole credential. Embedding hosts implement the same contract on
their own storage and test it against `test/fixtures/preview-policy/v1.json`. The CSP must
stay **byte-identical** to `previewSnapshotCspHeader()`, because a different sandbox
silently changes what author code can do.

Every response, 404s included, carries `X-Content-Type-Options: nosniff`,
`Referrer-Policy: no-referrer`, the preview `Permissions-Policy` and
`Access-Control-Allow-Origin: *`, which is sound only because the route is authless and
must never be paired with credentials.

| | Scriptable document (HTML, XHTML, SVG, XML, PDF) | Everything else |
|---|---|---|
| `Content-Security-Policy` | `sandbox …` | absent |
| `Cache-Control` | `no-store` | `no-cache` |
| `ETag` / `Accept-Ranges` | absent | `"{previewId}-{publishSeq}-{path}"` / `bytes` |
| Conditional / partial | none | `If-None-Match` → 304; single range → 206/416 |

- **The ETag includes a publish counter.** A replace keeps the id so the iframe URL stays
  valid; a tag made of id and path alone would answer 304 with the previous bytes. It
  never hashes bytes.
- **An invalid `Range` is ignored, not rejected** (RFC 9110): it answers `200` with the
  full body. Only a valid but unsatisfiable range answers `416`.
- The bare capability root answers `302` with a **relative** `Location`, so it survives
  any `BASE_PATH`.

Snapshots live in memory: 30 minutes idle (renewed by management writes only), 8 hours at
most, two per user, capped by `MAX_UPLOAD_SIZE` and a file count.

## Electron

`preview` is a `standard`, `secure` scheme without Service Workers or CORS, so
`preview://{id}` is a different origin from `app://localhost` by scheme and host. The main
process serves one in-memory snapshot per window with the headers above
(`app/preview-snapshot-scheme.js`). It checks the sender of every IPC message
(`app/ipc-sender-guard.js`: only the main frame of an `app://localhost` window is
answered) and never gives author content a window that carries the preload: "open in a new
tab" is a sandboxed `preview://` window the main process creates without one.

## Static bundle and PWA

With no server, the snapshot page is inlined (styles, scripts, images, fonts, local media)
and loaded through `srcdoc` into the same sandbox, which is set before the load. The
document asks the editor to navigate between pages and to open project files by
`postMessage`; the editor accepts such a message only when `event.source` is one of its
two preview frames, and gives a viewable type only to inert files. The same inlining
pipeline serves the same-origin fallback used where a Service Worker cannot register; the
difference is the sandbox.

## External video

A provider's player does not work in an opaque document. The snapshot carries the shared
external-media child (`preview/previewExternalMedia.js`), and the editor page attaches the
host with its strict policy: only a provider of the shared registry is played, in a panel
above the preview frame, when the learner presses the box's button. Provider frames are
set aside before the document loads, so nothing is asked of a provider until then. The
Interactive Video iDevice drives that same player. See
[External media in isolated content](external-media-vendoring.md). In the default filtered
preview these embeds play inline.

## Threat model

- **Assets:** the editor DOM and JavaScript context, Yjs state, session cookies, host LMS
  credentials (embedded), editor-origin storage, the user's machine (Electron).
- **Adversary:** a malicious project, or a collaborator adding active content
  mid-session. In the isolated document their script runs and can forge any `postMessage`.
- **Out of scope:** network requests made from inside the isolated document, deceptive
  content, and the trust model of published exports. This is why the serving CSP is
  `sandbox` only and does not restrict `frame-src` or `connect-src`.

## Known limitations

- **External embeds while enabled** play above the preview, not where the author put them,
  and only for registry providers; any other embed keeps a link. If the two media bundles
  cannot be loaded (an offline PWA that never fetched them) the isolated preview is shown
  with its embeds as written.
- **Interactive Video while enabled:** the released iDevice script still requests
  `https://www.youtube.com/iframe_api` once as it starts. A video of a provider other than
  YouTube is offered without its questions.
- **Electron:** `Range` requests on `preview://` are answered whole, so seeking in a large
  local video downloads it again.
- **Static bundle / PWA while enabled:** PDF embeds become "open in a new tab" links;
  local media above 25 MiB per file does not play; "open in a new tab" shows the
  **filtered** preview, because an inlined document has no URL. Only statically referenced
  resources are inlined: what a script fetches at run time by relative URL (MathJax's
  components and fonts, for example) fails, so formulas are not typeset there.
- **Every refresh while enabled** re-uploads or re-inlines the whole snapshot.
- **Already-running contexts:** a stale tab or installed PWA keeps running the code it
  loaded.

## YouTube "Error 153" and `referrerpolicy`

Independent of sandboxing, YouTube's player answers Error 153 when it cannot read the
`Referer` header. See
[embedding.md](embedding.md#youtube-error-153-and-referrerpolicy).
