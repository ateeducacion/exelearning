# Preview architecture and trust boundary

The editor preview renders two trust levels: the **official** runtime (bundled themes, libraries,
MathJax, iDevice runtimes) and **author-controlled** content (HTML fields, component
properties, custom head, footer and CSS, imported `.elp`/`.elpx` projects). The official
runtime must keep working; author active content must not reach the editor's DOM, storage
or session.

This browser experiment puts the interactive course in an opaque sandbox on first
render. The shield describes author scripts. It never grants access to the editor.
Theme-only projects do not show the shield. Installation of an imported style remains
a separate decision.

The original opt-in architecture and the shared media contract are documented in
these records.

- [ADR-9999-01](../architecture/adr/ADR-9999-01-filter-the-preview-by-default-and-isolate-enabled-author-content.md):
  the trust boundary, activation and revocation;
- [ADR-9999-02](../architecture/adr/ADR-9999-02-serve-the-isolated-preview-by-runtime-transport.md):
  the transport each runtime uses;
- [ADR-9999-03](../architecture/adr/ADR-9999-03-play-external-media-on-the-trusted-host.md):
  external video in an isolated document.

## Transports

Only the editor chooses the transport. If the browser cannot prepare the isolated
document, it shows a preview error. It never retries with author content under the
editor's origin.

| Runtime | First interactive preview | Permission control |
|---|---|---|
| Web, static, PWA or embedded browser editor with a declared server or static mode | Local opaque frame | Information only |
| Desktop | Filtered Service Worker preview | The preload bridge serves the enabled snapshot on `preview://{id}` |
| Desktop without a bridge | Filtered Service Worker preview | Unavailable |
| Older integration without a runtime mode | Filtered Service Worker preview | The server or the LMS serves the enabled snapshot |

`resolvePreviewTransport()` in `public/app/utils/previewContentPolicy.js` owns this
choice. Every isolated preview uses the same sandbox without `allow-same-origin`.
`src/shared/security/previewSandbox.ts` defines its tokens. The browser gives neither
the author frame nor its detached wrapper the editor's address as a referrer.

## Desktop and legacy permission states

```mermaid
stateDiagram-v2
    [*] --> filtered
    filtered --> opaque_enabled: user allows author scripts
    filtered --> filtered: refused (electron-blocked, or the transport fails)
    opaque_enabled --> filtered: disable / revoke / project replaced / session end
```

The grant belongs to one project in one editor session. It survives the author's own
edits, undo and redo. A collaborator's update, a file import or any update that cannot be
identified revokes it and retires the snapshot.

The policy for same-origin surfaces (`createPreviewContentPolicy()`: Service Worker
preview, inlined fallback, print preview) takes no input and is always filtered. The grant
switches the transport; it never loosens what a same-origin document is built with.

## Theme files

Only a bundled theme can style the editor itself. Imported and site themes keep their
selection and their files, but the editing canvas uses its own defaults. The filtered
preview and print use the selected built-in theme or fall back to the bundled base style.
A missing custom icon uses the base information icon where available.

The build manifest names the bundled themes. `ResourceFetcher.fetchBuiltinTheme()`
reads their ZIP or static file list into a separate memory cache. It never consults
project files, IndexedDB user themes or the host's uploaded theme registry. Print also
takes its URL from the built-in catalog. A local installation grants no script permission.

The isolated interactive preview loads the complete theme and course. A remote
change, import or project replacement retires the old document and its tabs. Browser
previews rebuild in isolation. Desktop and legacy hosts revoke the previous grant
when the theme changes. Project files remain intact for export.

## Filtering on trusted surfaces

Only **active** content in author-controlled fields: scripts, inline `on*` handlers,
`javascript:` and active `data:` URLs, `srcdoc`, `base`, `meta refresh`, HTML imports,
`form action`, SVG scripts and handlers, and active XML processing instructions. Official
scripts, bundled themes, MathJax and iDevice runtimes are never filtered.

`<object>` and `<embed>` are decided per element: a PDF or media resource is kept, one that
loads a scriptable document (HTML, XHTML, SVG, XML, a dangerous scheme, an active `data:`
URL) is removed, as is an untyped one with an unknown resource. `<applet>` is always
removed. An iframe of a known video provider (`public/app/utils/trustedEmbedHosts.js`)
keeps a cross-origin sandbox and plays inline.

`PreviewDocumentAdapter` applies the filter to a clone; a metadata field it has not
classified is treated as author HTML. No preview path changes the Yjs document, stored
project data or saved exports.

## Desktop and legacy activation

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
or `ElectronPreviewSnapshot` over the preload bridge.

## Serving contract (capability route)

`POST /api/preview-snapshot` (authenticated; a request marked `Sec-Fetch-Site: cross-site`
is refused) creates or replaces a snapshot from a ZIP and returns
`{ previewId, previewUrl }`; `DELETE /api/preview-snapshot/{previewId}` removes it.

`GET /preview-snapshot/{previewId}/{path}` is authless and cookieless: the unguessable id
and its lifetime are the whole credential. Embedding hosts implement the same contract on
their own storage and test it against `test/fixtures/preview-policy/v1.json`. A host can
restrict the sandbox further. Moodle omits `allow-presentation` and adds resource
directives. The browser enforces both the iframe restrictions and the response CSP.

Neither layer permits popups. In a viewer with the shared media host, a reader can
still follow a web link in a new tab. The [link checks](external-media-vendoring.md#loading-them)
run in the host. A directly opened package URL has no such host.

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

## Browser preview

The editor sets the sandbox before navigating to a small `data:` document. Only
the bootstrap and a new random token travel in the URL. The bootstrap opens a
one-use `MessagePort` before any course script runs. The editor checks the sending
window, opaque origin, token and port count. It then sends the page and the file
handles referenced on it. A refresh, close or new document cancels the previous
listener. The bootstrap closes the port and creates object URLs in the isolated
document. Page teardown revokes them.

The browser exporter reuses existing audio and video blobs when available. It still
resolves other files and converts subtitles through the shared exporter. Large files
that require a byte buffer are read in 32 MiB slices for WebKit compatibility.
The browser builds the preview locally, so it avoids a second ZIP upload. Import,
normal project synchronization and publication still have their own limits.

**Download source** asks the editor for an ELPX export of the current project.
The isolated document cannot fetch the relative paths in the export manifest.
The editor checks the sending frame, opaque origin and recent user activation
in the containing window. It downloads the project locally without sending
the archive or a file handle to the course.

**Open in a new tab** loads the trusted `app/preview.html` page, included in the PWA
cache. It has a real address for provider checks. Only the expected same-origin tab can
claim its snapshot. The author document runs in a separate sandbox inside that tab.
Its host accepts navigation and file requests only from that frame and only serves
inert file types for display. Closing the panel leaves the tab usable. Retiring the
snapshot or replacing the project closes the isolated tabs. Keep the editor open for
navigation between pages. When the browser is offline the editor mounts the same
sandbox in a blank tab without fetching a host page or an external player.

## External video

A provider's player does not work in an opaque document. The snapshot carries the shared
external-media child (`preview/previewExternalMedia.js`), and the editor page attaches the
host with a strict policy. It requests a registry provider only when the learner presses
Play. The host aligns the player with the original box and clips it to the preview
frame. The Interactive Video iDevice drives a separate panel to keep its questions
visible. See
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

- **External embeds in an isolated frame** play in place for known providers with a usable slot.
  Other sites keep a link. If the two media bundles
  cannot be loaded (an offline PWA that never fetched them) the isolated preview is shown
  with its embeds as written.
- **Interactive Video** the released iDevice script still requests
  `https://www.youtube.com/iframe_api` once as it starts. A video of a provider other than
  YouTube is offered without its questions.
- **Electron:** `Range` requests on `preview://` are answered whole, so seeking in a large
  local video downloads it again.
- **Browser preview** opens embedded PDFs in a separate tab. Only
  statically referenced resources are included. Relative runtime fetches for other
  resources, such as MathJax components, can fail. The browser import limits are
  200 MiB per entry and 500 MiB in total after decompression. Memory use still depends
  on the size of the snapshot and the device.
- **Filtered fallback without a Service Worker** still limits inlined media to 25 MiB.
- **Content refreshes** regenerate the local snapshot or republish a legacy snapshot.
  Pinning and unpinning reuse the current snapshot.
- **Already-running contexts:** a stale tab or installed PWA keeps running the code it
  loaded.

## YouTube "Error 153" and `referrerpolicy`

Independent of sandboxing, YouTube's player answers Error 153 when it cannot read the
`Referer` header. See
[embedding.md](embedding.md#youtube-error-153-and-referrerpolicy).
