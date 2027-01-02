# Preview architecture and trust boundary

The editor owns the Y.Doc, file handles and session. A lesson can contain
arbitrary HTML, JavaScript, CSS, attachments and theme files. Run it in an
opaque iframe from the first interactive preview. Never grant the lesson
`allow-same-origin` or permission to create popups.

| Surface | Trusted responsibility | Where the lesson runs |
|---|---|---|
| Web, static, installed PWA and embedded editors | Build current HTML5 files locally | A fresh sandboxed document per page |
| Electron | Keep the editor preload, file access and window policy in the editor | The same document loader, including detached views |
| Published eXe view | Recheck the public link and project revision | The sandboxed response under `/view/:publicViewId/_/*` |
| WordPress, Omeka S and Moodle | Authorize and serve published assets and own saves | Sandboxed content response and iframe |

## Local lifecycle

1. `PreviewPanelManager` calls `SharedExporters.generatePreviewFiles` with the
   current document manager, resource fetcher and asset manager. The export can
   include edits the host has never received. No temporary ZIP, preview session,
   worker installation or desktop IPC is needed. Normal synchronization, project
   save, source download and export are separate operations.
2. `previewDocument.js` checks the sandbox before setting `src`. The fixed
   `data:` bootstrap creates a channel before author code runs. The parent
   requires the expected frame, the serialized opaque origin, a fresh random
   token and one port. After 15 seconds without that handshake, retire the
   bootstrap and offer a retry. Navigation and disposal cancel the wait.
   The deadline never applies to a connected document.
   The loader also writes the frame's `allow`, which the
   [reader's contract](embedding.md#local-elpx-reader) states.
3. Send page markup and Blob handles through the port. The child creates
   its own object URLs, then runs the lesson. A page with an embedded
   website can request another known HTML page in that website's directory.
   Each child creates its own URLs. Ordinary pages close the port immediately.
4. Links within the lesson select entries from the captured file map. Host
   actions check the sending frame. Opening an attachment or exporting source
   requires user activation. A host-created download uses an inert type for
   scriptable documents. PDF viewing uses the bundled PDF.js wrapper.
   A link to a page may be followed even when a script cancelled its click,
   and a link that asks for a new window cannot open one: the
   [reader's contract](embedding.md#local-elpx-reader) states both rules, and
   `cancelledPageLink` in `previewDocument.js` is the first of them.
5. The detached shell (`app/preview.html`) hands off to the editor and drops its
   opener. An offline browser can use an empty window instead. Each tab owns
   its player and current page. Closing the panel leaves tabs active. Project
   replacement, remote changes and editor teardown retire old views.
   Refresh discards stale generations. Navigation releases document URLs and
   ports. A missing renderer or failed export must never enable trusted execution.

The portable loader defaults to learner mode. The editor explicitly opts
into teacher mode in panel, pinned and detached views. Lesson URLs cannot
select it. Drive and Omeka S Playground take the same optional
[ELPX reader](embedding.md#local-elpx-reader) from the editor distribution.
It bundles the loader, resource helpers and ZIP decoder. The editor does
not load the reader for its own previews. The media child belongs to
standalone pages, never to iDevice fragments.

Pinning, unpinning and detaching start a new document at the current lesson
and anchor. On refresh the editor's newly selected page takes precedence.
Otherwise the exporter maps the current page ID to its new filename. A deleted
page falls back to the start. Only reader parameters survive navigation.
Script state belongs to the old document and is discarded.

The installed PWA still uses `service-worker.js` for the application. Older
preview registrations are retired by script URL and scope. Load the installed
app online after installation, then visit the relevant project pages before
disconnecting. The initial shell cache is incomplete. An opaque frame cannot
use the editor's worker for arbitrary dynamic requests.

## Resources and limits

`previewResources.js` resolves known package entries and prepares the HTML
and CSS for each document. Some activities select an image at run time, so
each export indexes the images under `content/resources/` and `theme/` once.
Each page starts with its own copy of this map and adds only its own resources.
Game scripts with literal icon names use the image beside the packaged script.
This also works in Playground where the opaque frame cannot use the host's
Service Worker. Computed names still need the installed iDevice directory.
A `url(...)` naming an indexed image in a style that a script sets on an
element of the page is resolved against the same index. A style set before
the element is in the page, or written into a `<style>` element, is not.
Detached tabs keep their original export until the tab or project closes.

Keep native audio, video and image handles where available. Local seeking
uses the browser's Blob support. The address of an audio or video file or
of a subtitle track keeps the file name as a fragment, as the
[reader's contract](embedding.md#local-elpx-reader) says.
Importing and exporting large archives can still use substantial memory.
Each detached view can retain an export.
The renderer resolves packaged attributes, relative CSS URLs, known image
names, literal fetch and import targets and direct module siblings. It
does not emulate the network. Computed fetch paths, arbitrary module graphs,
deeply nested documents, online providers and uncached runtime files can fail.
An extracted HTML site gets the resources under its directory. Test the final
export on the intended publication host as well.

## Trusted surfaces

The shield reports detected author scripts and handlers. A theme script alone
does not show it. Installation of an imported theme is independent. Use
`createReportingPreviewContentPolicy` for the isolated interactive lesson.
Keep print on `createPreviewContentPolicy`, which filters active author fields,
including inline handlers, active URLs, unsafe document embeds and CSS
breakouts. Project data remains available for export. The editor and print
use bundled themes. `ResourceFetcher.fetchBuiltinTheme` keeps these assets
separate from project, installed and host-uploaded styles.

Electron keeps `app://localhost/`. The detached shell, document and print
windows have no editor preload. `app/ipc-sender-guard.js` requires an editor
entry URL and the sender's main frame. `app/main.js` restricts navigation and
window creation. Context isolation and sandboxing remain enabled.

## Publication and external media

A published document needs response-level CSP sandboxing even when opened
directly. The host chooses how to authorize files, deny raw file access,
handle revocation and support conditional and range requests. WordPress and
Omeka S use public package links. A private page or item does not make an
already published file URL confidential. Moodle enforces its own grant,
revision and attempt checks. Only Moodle can acknowledge a grade save.
Course scripts can still send arbitrary scores or contact remote services.
Sandboxing protects the host and cannot certify a learner's answers.

The [shared host and child](external-media-vendoring.md) implement the player,
provider policy, external link mediation, frame lifetime and positioning.
The host owns the trusted wrapper. The child can use a fresh memory-only
storage substitute. Verify different sentinel values across documents to
distinguish this substitute from the editor's storage. Inline videos use
provider controls. A failed provider can offer a link. Interactive Video
retains its question timing and scoring in the iDevice.

## Distribution and checks

1. Build the matching core with `make build-static`. Keep the paired host,
   child and manifest together. Verify the pinned build hash. Protocol
   compatibility alone does not establish editor compatibility.
2. Carry any fix to `AssetResponse` to its copies in WordPress, Omeka S and
   Nextcloud. Moodle uses its native File API. Vendor the same viewer in
   every host. See the [Nextcloud example](external-media-vendoring.md#loading-them).
3. Release a complete editor with the local loader and [embedding](embedding.md#preview)
   changes before updating plugin editor pins and Playground blueprints.
   The older v4.0.6 editor is incompatible. Do not copy a marker file into it.
   Install full ZIPs and verify editing, save, reopen, publication and grading.
   Remove stale files from older pilot installations.

See [isolation](../architecture/adr/ADR-55-01-isolate-author-and-theme-scripts-in-browser-previews.md),
[transport](../architecture/adr/ADR-55-02-serve-the-isolated-preview-by-runtime-transport.md)
and [media](../architecture/adr/ADR-55-03-play-external-media-on-the-trusted-host.md).
