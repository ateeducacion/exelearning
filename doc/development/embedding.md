# Embedding eXeLearning in LMS Plugins

This guide covers how to embed the eXeLearning static editor inside an iframe for LMS integrations (WordPress, Moodle, Drupal, Omeka-S, etc.).

## Overview

The embedded static editor communicates with its parent window via a `postMessage`-based protocol. This allows LMS plugins to:

- Open project files (`.elpx`)
- Save/export projects
- Control the editor UI (hide menus, buttons)
- Query editor state

### Architecture

```
┌──────────────────────────────────────────┐
│           Parent Window (LMS)            │
│                                          │
│  1. Set window.__EXE_EMBEDDING_CONFIG__  │
│  2. Load editor in <iframe>              │
│  3. Listen for EXELEARNING_READY         │
│  4. Send/receive postMessage commands    │
│                                          │
│  ┌────────────────────────────────────┐  │
│  │         <iframe>                   │  │
│  │   eXeLearning Static Editor        │  │
│  │   ├── Reads __EXE_EMBEDDING_CONFIG │  │
│  │   ├── EmbeddingBridge (postMessage)│  │
│  │   └── Local opaque preview         │  │
│  └────────────────────────────────────┘  │
└──────────────────────────────────────────┘
```

## Quick Start

For a same-origin installation, inject this configuration into the editor's
HTML before the editor starts.

```html
<script>
// Configuration must be set BEFORE the iframe loads
window.__EXE_EMBEDDING_CONFIG__ = {
    basePath: '/path/to/exelearning/static',
    parentOrigin: window.location.origin,
    trustedOrigins: [window.location.origin],
    hideUI: {
        fileMenu: true,
        userMenu: true,
    },
};
</script>
```

In the host page, check the sending frame and origin before acting on a message.

```html
<iframe
    id="exe-editor"
    src="/path/to/exelearning/static/index.html"
    style="width: 100%; height: 600px; border: none;"
></iframe>

<script>
const editor = document.getElementById('exe-editor');
window.addEventListener('message', (event) => {
    if (event.source !== editor.contentWindow || event.origin !== location.origin) return;
    if (event.data?.type === 'EXELEARNING_READY') {
        console.log('Editor ready!', event.data.version);
    }
});
</script>
```

## Configuration Reference

Set `window.__EXE_EMBEDDING_CONFIG__` on the **iframe's** `contentWindow` before the editor loads. This is typically done by injecting a `<script>` tag into the iframe's HTML or by using a wrapper page.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `basePath` | `string` | `'.'` | Base URL for static files. Overrides auto-detection. |
| `initialProjectUrl` | `string` | unset | Load an existing package at startup. Wait for explicit import confirmation before replacing it. |
| `usePackageTheme` | `boolean` | `false` | In a disposable export iframe, use the bundled style without asking to install it. The site's theme policy still applies. |
| `parentOrigin` | `string` | `null` | Origin of the parent window (used for initial response). |
| `trustedOrigins` | `string[]` | `[]` | Allowed message origins. Empty = accept all. |
| `locale` | `string` | auto | Override locale (e.g., `'es'`, `'en'`). Takes precedence over the user's saved language preference on every load, so a language change made in the editor is not kept across reloads while the host keeps passing `locale`. |
| `hideUI` | `object` | `{}` | UI elements to hide (see below). |

### `hideUI` Options

| Key | Type | Effect |
|-----|------|--------|
| `fileMenu` | `boolean` | Hides the File dropdown menu |
| `saveButton` | `boolean` | Hides Save and leaves Ctrl/Cmd+S and Ctrl/Cmd+Shift+S to the host. Register a keydown listener in the trusted editor document to handle them. |
| `shareButton` | `boolean` | Hides the Share button |
| `userMenu` | `boolean` | Hides the user menu |
| `downloadButton` | `boolean` | Hides the Download button |
| `helpMenu` | `boolean` | Hides the Help menu |

## Initialization (Two-Stage Ready Lifecycle)

The editor has a **two-stage ready lifecycle**:

### Stage 1: `EXELEARNING_READY`

Fires when the editor infrastructure is loaded (translations, UI, iDevices list, etc.). At this point, the parent can send `OPEN_FILE` or `CONFIGURE` commands, but the project document is **not yet loaded** — commands like `REQUEST_SAVE`, `REQUEST_EXPORT`, or `GET_STATE` may fail or return empty data.

```javascript
// From within the iframe (editor code):
window.eXeLearning.ready.then((info) => {
    console.log(info.version);       // e.g., '4.0.0'
    console.log(info.capabilities);  // ['OPEN_FILE', 'REQUEST_SAVE', ...]
});

// From the parent window (LMS plugin):
window.addEventListener('message', (event) => {
    if (event.data?.type === 'EXELEARNING_READY') {
        const { version, capabilities } = event.data;
        // Editor infrastructure is ready — can send OPEN_FILE or CONFIGURE
    }
});
```

### Stage 2: `DOCUMENT_LOADED`

If the host supplies `initialProjectUrl`, enable save and export only when
`projectImported === true`. An older editor may omit this field even when
the requested file failed to load. Keep the original file in that case.

Without a startup file the editor announces `DOCUMENT_LOADED` with
`projectImported: false`. A host can start a new project or send `OPEN_FILE`
and await its matching `OPEN_FILE_SUCCESS` before editing an existing file.

```javascript
// Same-origin host opening an existing project through initialProjectUrl.
window.addEventListener('message', (event) => {
    if (event.source !== editor.contentWindow || event.origin !== location.origin) return;
    const message = event.data;
    if (message?.type === 'DOCUMENT_LOAD_ERROR') {
        showImportError();
    } else if (message?.type === 'DOCUMENT_LOADED') {
        if (message.projectImported === true) enableSaveAndExport();
        else showImportError();
    }
});
```

For a background export, create a fresh iframe with `initialProjectUrl` and
`usePackageTheme: true`. The editor reads the style from the imported package
into the frame's resource cache without installing it in the user's library.
Remove the iframe after the export or a load error. Leave this option off
during interactive editing so the author can choose whether to install the style.

### Typical Lifecycle

```
1. Editor loads in iframe
2. EXELEARNING_READY fires → parent can send OPEN_FILE, CONFIGURE
3. Project document loads (Yjs, IndexedDB, structure)
4. DOCUMENT_LOADED reports the import result, or DOCUMENT_LOAD_ERROR reports failure
```

## Optional host modules

The static ZIP includes `app/embedding/manifest.json`. Its `version` and
`build` identify the editor. Its `capabilities` come from the same list as
`EXELEARNING_READY`. Verify the downloaded ZIP's checksum separately. Older
ZIPs can lack this file. Check the actual frame's messages before saving.

Look for `OPAQUE_PREVIEW` when installing the isolated editor. A host that
uses an initial URL also needs `PROJECT_IMPORTED`. A host with managed
themes can supply `themeRegistryOverride` in `__EXE_EMBEDDING_CONFIG__`
when the manifest lists `THEME_REGISTRY_OVERRIDE`. The static editor applies
the registry after parsing its configuration. Setting `blockImportInstall`
disables installing project themes. It cannot enable a disabled setting.
An unavailable editor should leave the independent course viewer usable.

Run `node path/to/verify.mjs --editor dist/static` on the extracted ZIP
before packaging. Use the reviewed verifier from the shared media distribution.
It checks the editor files, build identity fields, required capabilities and both
media scripts. Add `--build-hash <media-build-hash>` to pin the media runtime.
The static build runs this check too. Hosts need only a quick availability
check at request time.

### Editor client

When creating a **new** resource without a source URL, a host can explicitly
use `ready('DOCUMENT_LOADED', { allowBlank: true })`. Only an explicit
`projectImported: false` identifies a blank document. Keep the default for
existing resources. A missing import flag never authorizes saving.

The parent can import `app/embedding/EmbeddingClient.js` without a framework.
Use it with a trusted editor that has the embedding configuration above.
Subscribe before navigating the iframe. In this example the host owns
`frame`, `editorUrl`, `bytes`, `filename` and the storage operation.

```js
import { EmbeddingClient } from './app/embedding/EmbeddingClient.js';

const editor = new EmbeddingClient(frame);
const ready = editor.ready();
frame.src = editorUrl;
await ready;
await editor.openFile({ bytes, filename }); // transfers the ArrayBuffer

async function save() {
    const project = await editor.requestSave();
    await storeProject(project.bytes); // resolve only on a confirmed write
    return project.confirm(); // false means keep editing
}
```

By default the client expects an editor on the host's origin. When the
editor has a dedicated domain, pass its origin explicitly.

```js
const editor = new EmbeddingClient(frame, { editorOrigin: 'https://editor.example.org' });
```

Set the host origin in the editor's
`parentOrigin` and `trustedOrigins` before it starts. The client sends to that
one editor origin and accepts replies only from that origin and the supplied
frame. Use the exact HTTP(S) origin from deployment configuration, never a
course URL or the origin of the first message. The course preview keeps its
own opaque origin.

For a configured `initialProjectUrl`, call `editor.ready('DOCUMENT_LOADED')`
before navigating instead. Require `projectImported === true` for that
file. A blank editor can still receive `openFile`. Use `editor.onMessage`
for shortcuts or dirty events and `editor.destroy()` when closing the frame.

For a same-origin static installation with host-owned Save controls,
`new StaticEditorFrame(container)` creates a trusted editor iframe.
Call `await editor.load('/editor/index.html', locale)` with the installed
index before `openFile`. Never derive this URL from the uploaded course.
The host can use the same client events for keyboard shortcuts and resets.

Use `await editor.requestExport(format, filename)` for a download. It returns
validated bytes, the filename and optional MIME type. An empty export, an
unconfirmed import or a reload rejects the operation. Hosts that need a
longer deadline can pass `{ timeoutMs: 120000 }` to the constructor. Close
the client before removing its iframe.

Keep a single write in flight. A timed-out export produced no bytes for
the host to store. If a write loses its response, check the stored revision
before retrying. If confirmation times out after a successful write, keep
the editor open and report that the file was stored. Never retry a write
automatically. Older bridges without `CONFIRM_SAVE` only report dirty events.

### Local ELPX reader

For a complete remote ZIP, call `readPackageResponse(response, onProgress)`
after the host checks the HTTP status. It counts decoded bytes as they arrive,
including responses without a reliable content length. The optional callback
receives the current byte count and a total of zero when the length is unknown.
The package size limit only applies to this reader. The editor and HTTP range
requests keep their own policies.

Use `inspectPackage(entries, filename)` for root-level `index.html` or
`index.htm` and legacy ELP detection. To extract only a thumbnail, pass
`readPackage(bytes, DEFAULT_LIMITS, 'screenshot.png')`. All directory names
and sizes are checked before the selected file is read.

`mountPackage(frame, input, options)` sets the sandbox on a dedicated frame,
attaches the media host and returns a cleanup function with `.navigate`.
Cleanup detaches the player and removes the frame. A failed mount leaves
the empty frame in place so the host can replace it with an error. Use `renderPackage` for
a host that already observes its own frames. An optional `onPage()` returns
a receiver for messages sent with `window.__exePostMessage(value)` in that
document. Validate all values from the course. Its private port closes at
navigation or disposal.

A host that has the complete ELPX in the browser can import
`app/embedding/package-reader.min.js`. It exports `readPackage(archive)`,
`PREVIEW_SANDBOX` and `renderPackage(frame, input, options)`. Give the frame
the sandbox before mounting it. Pass the decoded `entries`, the validated
`indexEntry`, original `bytes` and `filename` as input. The host supplies
the external-media host and child, plus optional `teacher` and `retryLabel`
settings. Pass an installed editor asset `root` ending in a slash to reuse
its iDevices and MathJax. A standalone host uses `root: ''` (the default)
to load packaged icons, MathJax extensions and fonts, with case-insensitive
lookup for older web exports. It needs no editor or content service worker.
An incomplete export must be fixed at its source.

The loader writes the frame's `allow` on every page: no camera, microphone,
geolocation or payment, and `fullscreen *`, so that a game's fullscreen button
works in every engine. A bare `fullscreen` names the origin of the frame's
address. A `data:` document has none, and Firefox and Safari then refuse.
A host that writes the course frame itself, as for published content, gives
the same permission: `fullscreen *` in `allow`, or `allowfullscreen` with no
`fullscreen` entry in `allow`.

The editor calls `preparePreviewPage` with its in-memory export. The reader
calls it with decoded entries, then uses the same opaque document loader.
Only the reader imports the ZIP decoder. Neither host reads the course DOM.

The optional `initial` position is `{ path, search, hash }`. The loader
forwards `q`, `nav`, `exe-presentation` and the fragment. Only the host can
enable teacher mode. By default the reader handles course links. Supply
`onNavigate(position)` to own navigation, call `dispose.navigate(position)`
to show a page or replay history, and store positions only after success.
Set `openExternal: false` to retain native web links in the sandbox. Use
`onMissing` to report unavailable links or a missing original archive for
a legacy restored course. Call the returned `dispose()` and detach the
media host before replacing the frame.

The reader follows a link to a page of the package even when a script
cancelled the click, provided the click fell on the link itself. Themes
exported by earlier versions close their menu on a narrow screen this way:
they cancel the click and assign the location, which a document without an
address cannot resolve. The reader follows the link's own address, and for a
link of the course menu (`#siteNav`) adds `nav=false`, as those themes do, so
the next page opens with its menu closed. A cancelled click on something
inside a link, such as the button that unfolds a submenu, is left alone. The sandbox
opens no window, so a link that asks for one (`target="_blank"`) on a
packaged image downloads the file, like other attachments. A link with a
`download` attribute is left to the browser.

The reader checks paths, entry count and byte limits before returning
binary entries. Audio and video use a reusable `Blob` per entry. Other
entries are `Uint8Array` values. In the course page the address of an audio
or video file, or of a subtitle track, ends in the file name as a fragment
(`blob:…#/clip.mp4`): page scripts and the media player read the kind of
file from it. An image that a script names at run time, in a `src` or in a
`url(...)` of a style it sets on an element of the page, resolves to the
packaged file. The host can still download the original
ELPX or pass it to the editor. Budget for both the original and expanded
data. Published content can continue using HTTP and range requests
without this module.

Pass the result of `readPackageResponse(response)` directly to `readPackage`.
The reader can use slices of the downloaded `Blob` for uncompressed audio and
video. If the host already has an `ArrayBuffer`, pass it directly. Wrapping
those bytes in `new Blob([bytes])` can prevent Firefox from seeking in large
media sent to the isolated frame. The reader prepares media from bytes once,
including compressed entries. It reports decompression errors on open and
does not check entry checksums.

Pass a local `File` directly too. The reader copies its stored media one file
at a time so removing the drive or changing the file cannot interrupt playback.
The browser may keep that copy on disk. A slice of a `File` or a `Blob` made
with `new Blob([file])` still depends on the original file.

If a host needs its own snapshot, use `await fileResponse(file).blob()`.
To send a downloaded package to the editor, use
`await fileResponse(blob).arrayBuffer()`. This reuses the download and reads
large files in 4 MiB blocks. WebKit can reject a single read or stream of
the entire file. The editor still needs the complete buffer for import.

Rebuild the distributed file with `bun scripts/build-package-reader.ts`
after changing its source, preview helpers or fflate.

## postMessage Protocol

All messages follow this structure:

```javascript
{
    type: 'MESSAGE_TYPE',   // Required
    requestId: 'unique-id', // Optional, for request/response correlation
    data: { ... },          // Optional, message-specific payload
}
```

### Messages Reference

#### `EXELEARNING_READY` (editor -> parent)

Sent when the editor infrastructure is initialized (Stage 1). The project document may not be loaded yet — see `DOCUMENT_LOADED` for Stage 2.

```javascript
// Received by parent:
{
    type: 'EXELEARNING_READY',
    version: '4.0.0',
    capabilities: ['OPEN_FILE', 'REQUEST_SAVE', 'CONFIRM_SAVE', 'GET_PROJECT_INFO', 'REQUEST_EXPORT', 'GET_STATE', 'CONFIGURE']
}
```

#### `DOCUMENT_LOADED` (editor -> parent)

Sent when the document is ready (Stage 2). Check the import result before replacing a stored project.

```javascript
// Received by parent:
{
    type: 'DOCUMENT_LOADED',
    projectImported: true,
    projectId: 'uuid-...',
    isDirty: false,
    pageCount: 5
}
```

#### `DOCUMENT_LOAD_ERROR` (editor -> parent)

A configured project could not be downloaded or imported, or the user cancelled
the import. The message carries a generic error without the project URL.
The editor rejects `REQUEST_SAVE` and `REQUEST_EXPORT` until an import succeeds.
A host can reload the editor to retry or send `OPEN_FILE` with the intended file.

#### `OPEN_FILE` (parent -> editor)

Open a `.elpx` file from bytes. Cancellation and ZIP limit rejections return
`OPEN_FILE_ERROR` with the same `requestId`. Keep the previous project identity.

```javascript
// Send to editor:
iframe.contentWindow.postMessage({
    type: 'OPEN_FILE',
    requestId: 'open-1',
    data: {
        bytes: arrayBuffer,      // Required: ArrayBuffer of the .elpx file
        filename: 'project.elpx' // Optional: filename (default: 'project.elpx')
    }
}, '*');

// Response: OPEN_FILE_SUCCESS or OPEN_FILE_ERROR
{
    type: 'OPEN_FILE_SUCCESS',
    requestId: 'open-1',
    projectId: 'uuid-...'
}
```

#### `REQUEST_SAVE` (parent -> editor)

Request the current project as `.elpx` bytes.

```javascript
// Send to editor:
iframe.contentWindow.postMessage({
    type: 'REQUEST_SAVE',
    requestId: 'save-1',
}, '*');

// Response: SAVE_FILE
{
    type: 'SAVE_FILE',
    requestId: 'save-1',
    bytes: ArrayBuffer,
    filename: 'project.elpx',
    size: 12345
}
```

`SAVE_FILE` delivers bytes. A host should enable saving only after the
intended document has loaded, allow one save at a time and use a fresh
`requestId` for each attempt. Check the editor origin, frame, reply type,
request ID and non-empty bytes before writing. Keep the editor open on error.

#### `CONFIRM_SAVE` (parent -> editor)

If `EXELEARNING_READY.capabilities` includes `CONFIRM_SAVE`, send
`data: { confirmSave: true }` with `REQUEST_SAVE`. The editor keeps the
document dirty while the host writes the file. On success, send the original
ID back to the same editor.

```javascript
iframe.contentWindow.postMessage({ type: 'CONFIRM_SAVE', requestId: 'save-1' }, editorOrigin);
```

The matching `STATE` reply includes `isDirty`. Close only when it is
`false` and the host has seen no later edit. A new edit during export or
storage stays dirty. The editor accepts a confirmation only once for the
latest delivered save of the same document. Treat `CONFIRM_SAVE_ERROR` or
a missing reply conservatively. Check the stored version before repeating a
write that already succeeded.

On failure or cancellation, omit confirmation and offer a retry with a new
ID. `REQUEST_EXPORT` never acknowledges a save. Without opt-in, delivery
retains the legacy clean transition for an unchanged document. Older editors
can emit `PROJECT_SAVED` before storage finishes. In that case the host
must track pending writes, subsequent edits and failures itself.

#### `REQUEST_EXPORT` (parent -> editor)

Export the project in any supported format.

```javascript
// Send to editor:
iframe.contentWindow.postMessage({
    type: 'REQUEST_EXPORT',
    requestId: 'export-1',
    data: {
        format: 'html5',              // 'elpx', 'html5', 'scorm12', 'scorm2004', 'epub3', 'ims'
        filename: 'my-course.zip',     // Optional
        options: {}                    // Optional, forwarded to the exporter
    }
}, '*');

// Response: EXPORT_FILE
{
    type: 'EXPORT_FILE',
    requestId: 'export-1',
    bytes: ArrayBuffer,
    filename: 'my-course.zip',
    format: 'html5',
    size: 54321
}
```

##### `options.forceEditableSource`

Every format except `elpx` honours the project's **Editable export**
(`exportSource`) property: with it off, the package ships without the
re-editable `content.xml` ([#2415](https://github.com/exelearning/exelearning/issues/2415)).
`elpx` always carries it, because the format requires it.

A host that stores the exported package **as the project** and re-opens it for
editing later must therefore set `options.forceEditableSource: true`. Otherwise
an author who turns the property off saves a package the host can never read
back. This applies to Moodle `mod_exescorm`, whose embedded editor round-trips
the SCORM 1.2 package it wrote; hosts that export `elpx` (`mod_exeweb`,
`mod_exelearning`) do not need it.

```javascript
data: {
    format: 'scorm12',
    filename: 'package.zip',
    options: {forceEditableSource: true}
}
```

The flag governs the packaged file only. It never changes what the author's own
exports from inside the editor contain, and it does not add the
"download source" link to the rendered pages.

#### `GET_PROJECT_INFO` (parent -> editor)

Get metadata about the current project.

```javascript
// Response: PROJECT_INFO
{
    type: 'PROJECT_INFO',
    requestId: 'info-1',
    projectId: 'uuid-...',
    title: 'My Course',
    author: 'Author Name',
    description: 'Course description',
    language: 'en',
    theme: 'base',
    pageCount: 5,
    modifiedAt: '2024-01-01T00:00:00Z'
}
```

#### `GET_STATE` (parent -> editor)

Get the current editor state.

```javascript
// Response: STATE
{
    type: 'STATE',
    requestId: 'state-1',
    isDirty: true,
    hasProject: true,
    pageCount: 5
}
```

#### `CONFIGURE` (parent -> editor)

Change UI configuration at runtime.

```javascript
// Send to editor:
iframe.contentWindow.postMessage({
    type: 'CONFIGURE',
    requestId: 'cfg-1',
    data: {
        hideUI: {
            saveButton: true,   // Hide save button
            fileMenu: false,    // Show file menu (if previously hidden)
        }
    }
}, '*');

// Response: CONFIGURE_SUCCESS
```

#### `SET_TRUSTED_ORIGINS` (parent -> editor)

Update the list of trusted origins for message validation.

```javascript
iframe.contentWindow.postMessage({
    type: 'SET_TRUSTED_ORIGINS',
    requestId: 'origins-1',
    data: {
        origins: ['https://my-lms.com', 'https://cdn.my-lms.com']
    }
}, '*');
```

### Event Notifications (editor -> parent)

The editor sends `EXELEARNING_EVENT` messages for state changes:

```javascript
// Project modified
{ type: 'EXELEARNING_EVENT', event: 'PROJECT_DIRTY', data: { isDirty: true } }

// Project saved
{ type: 'EXELEARNING_EVENT', event: 'PROJECT_SAVED', data: { isDirty: false } }
```

## Security

- **Origin validation**: When `trustedOrigins` is configured, the editor rejects messages from untrusted origins.
- **Empty trustedOrigins**: Accepts messages from all origins (useful for development).
- **Parent origin**: Stored from the first received message and used for all responses.

## Preview

An embedded editor runs [the same isolated viewer](preview-architecture.md)
as the standalone editor. It sends a generated page and local resources to
a sandboxed frame over a dedicated channel. It needs no preview endpoints,
worker registration or additional upload. Keep the editor's parent protocol
separate. Accept save messages only from the actual editor, with its expected
origin, and authorize the save on the server.

Ship the complete editor including `app/preview.html` at its configured
base path. If the trusted editor loads through `srcdoc`, set `<base href>`
to the editor directory. Serve the detached shell on the editor's origin.
The editor checks the reply's origin and the window it opened.
The lesson still runs in a separate sandboxed frame.

Allow the local data-document bootstrap under the editor's frame
policy. The editor uses `same-origin` as its default referrer policy and the
preview frame specifies `no-referrer`. The external player has an explicit
provider policy. See [viewer distribution](external-media-vendoring.md).

## YouTube "Error 153" and `referrerpolicy`

Separate from iframe sandboxing, YouTube's embedded player returns **Error 153**
(`embedder.identity.missing.referrer`) when it cannot read the HTTP `Referer` header — e.g. when
the host page's `Referrer-Policy` is `no-referrer`/`same-origin`, or the iframe has no
`referrerpolicy` attribute. Common sanitizers (and WordPress **Jetpack**'s embed handling) strip
the attribute, which triggers this.

eXeLearning therefore ensures every YouTube/Vimeo iframe it produces carries
`referrerpolicy="strict-origin-when-cross-origin"` (the per-iframe attribute **overrides** the
page policy):

- The collaborative sanitizer (`public/app/utils/sanitizeHtml.js`) **preserves** `referrerpolicy`
  (it is in `ADD_ATTR`).
- The export/preview renderer (`IdeviceRenderer.addReferrerPolicyToEmbeds`) **adds** it to
  YouTube/Vimeo iframes that lack it — covering existing content and every export format.

**Host integrators (WordPress/Moodle/Drupal/Omeka-S):** for full robustness also set the response
header `Referrer-Policy: strict-origin-when-cross-origin` on pages that embed eXe content, and —
on WordPress — make sure Jetpack's embed/shortcode handling does not rewrite eXe iframes (it
strips `referrerpolicy`).

## Teacher Mode

Content that an author marks as **Teacher only** (the `teacher-only` CSS class on blocks and
iDevices) is **hidden by default** in every exported package. Whether a viewer can reveal it
is driven entirely by a URL parameter, so host plugins switch between the student and teacher
experiences by changing the content URL only — **no injected CSS or JavaScript**.

| View | URL | Result |
|------|-----|--------|
| Student (default) | `index.html` | Teacher content hidden; no toggle. |
| Teacher | `index.html?exe-teacher=1` | The in-page Teacher Mode toggle appears (OFF by default); the viewer flips it to reveal teacher content. |

```javascript
// The parent only changes the iframe src — nothing else.
iframe.src = base + '/index.html' + (isTeacher ? '?exe-teacher=1' : '');
```

- `?exe-teacher=1` makes the self-serve toggle **available**; it does **not** reveal content on
  its own — the viewer activates the toggle, and its on/off state is remembered per browser in
  `localStorage`. Accepted truthy values: `1`, `true`, `yes`; the generic alias `?teacher-mode=1`
  and the legacy `?exe-teacher-toggler=1` are also accepted.
- Without the parameter there is no toggle and teacher content stays hidden (student view).
- The toggle's restored on/off state is applied in an early `<head>` script (before first paint),
  so there is no flicker.
- The parameter is propagated onto in-package navigation links, so the toggle stays available
  across pages of a multi-page export (works in same-origin and opaque-origin iframes).
- eXeLearning's own authoring preview loads the viewer with `?exe-teacher=1`, so the toggle is
  available in the preview and the author can reveal their own teacher content.

> **This is a presentation mode, not access control.** `?exe-teacher=1` only exposes a toggle;
> it is not authentication and is not a security boundary. Truly sensitive answer keys must be
> protected by a separate authenticated/password-gated feature, not by this flag.

## Example: WordPress Integration

```javascript
// ~90 lines instead of ~980 with direct hacks

(function() {
    'use strict';

    const EDITOR_BASE = '/wp-content/plugins/exelearning-editor/static';
    const container = document.getElementById('exe-editor-container');

    // Create iframe
    const iframe = document.createElement('iframe');
    iframe.style.cssText = 'width:100%;height:80vh;border:none;';
    iframe.src = EDITOR_BASE + '/index.html';
    container.appendChild(iframe);

    // Inject config before editor loads
    iframe.addEventListener('load', () => {
        // Config is read during editor initialization
        // For cross-origin, set config via URL params or wrapper page
    });

    // Listen for editor messages
    let editorReady = false;

    window.addEventListener('message', async (event) => {
        const { type, requestId } = event.data || {};

        switch (type) {
            case 'EXELEARNING_READY':
                editorReady = true;
                // Load existing project if editing
                const projectData = await fetchProjectFromServer();
                if (projectData) {
                    iframe.contentWindow.postMessage({
                        type: 'OPEN_FILE',
                        requestId: 'initial-open',
                        data: { bytes: projectData, filename: 'project.elpx' }
                    }, '*');
                }
                break;

            case 'SAVE_FILE':
                // Upload saved bytes to WordPress
                await uploadToWordPress(event.data.bytes, event.data.filename);
                break;

            case 'EXPORT_FILE':
                // Download export
                downloadBlob(event.data.bytes, event.data.filename);
                break;
        }
    });

    // Save button in WordPress UI
    document.getElementById('wp-save-btn').addEventListener('click', () => {
        if (!editorReady) return;
        iframe.contentWindow.postMessage({
            type: 'REQUEST_SAVE',
            requestId: 'wp-save-' + Date.now(),
        }, '*');
    });
})();
```

## Example: Moodle Integration

```javascript
(function() {
    'use strict';

    const editorUrl = M.cfg.wwwroot + '/mod/exelearning/static/index.html';
    const iframe = document.getElementById('exe-editor-iframe');
    iframe.src = editorUrl;

    window.addEventListener('message', (event) => {
        if (event.origin !== window.location.origin) return;

        switch (event.data?.type) {
            case 'EXELEARNING_READY':
                // Load course content
                loadCourseContent(iframe);
                break;
            case 'SAVE_FILE':
                // Save via Moodle AJAX
                saveToDraftArea(event.data.bytes);
                break;
        }
    });
})();
```
