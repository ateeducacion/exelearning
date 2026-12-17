---
id: ADR-55-01
title: "Isolate author and theme scripts in browser previews"
status: Proposed
date: 2026-12-14
tracking_issue: 55
deciders:
  - "@erseco"
reviewers: []
related:
  prs: [55, 2199, 2620]
  changes: [55-browser-preview-isolation]
  adrs: [ADR-55-02, ADR-55-03]
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Claude Code and Codex"
  model: "claude-fable-5-2 and GPT-6"
---

# ADR-55-01: Isolate author and theme scripts in browser previews

## Context

The editor preview renders two trust levels in one document. Themes, libraries, MathJax and
iDevice runtimes are maintained by the project. Authors add active HTML through the HTML
fields of an iDevice, component properties, the custom head, footer and CSS, and through
imported `.elp`/`.elpx` projects, which can be somebody else's. Before this decision all of
it rendered in a Service-Worker-served iframe that carries `allow-same-origin`, so an
author's JavaScript ran with the editor's origin: its DOM, the Yjs project state, IndexedDB,
the session cookies and, in the desktop app, a window whose top frame holds the preload
bridge.

## Problem

How can a teacher run an interactive project, including its imported theme, without
giving project code the editor's privileges?

## Decision drivers

- Keep interactive browser previews local so refreshing them requires no upload.
- Treat author markup and project-provided theme files as untrusted across runtimes.
- If isolation fails, the browser shows an error. A desktop or legacy integration can
  keep displaying its filtered preview.
- Preserve the original project and exported files.

## Options considered

- **Sanitize the final preview document.** Rejected: a whole-document sanitizer cannot tell
  the project's own scripts from an author's, and breaks maintained iDevices and themes.
- **Filter by default, run same-origin after a confirmation.** Rejected: "to see this
  content, click enable" is the social-engineering path, and a dialog does not change what
  the code can reach once it runs.
- **Upload the whole project on each refresh.** Rejected for browser previews because
  the editor already has local blobs and static deployments have no application server.
- **Restrict the preview with resource directives (`script-src`, `frame-src`,
  `connect-src`).** Rejected: a script policy cannot separate official from author scripts
  in generated pages, and a frame or connect policy refuses the embeds authors legitimately
  use (H5P, maps, GeoGebra) while protecting nothing in scope. The editor is protected by
  the origin boundary, not by what the isolated document may fetch.
- **Isolate the interactive browser preview from first render.** Chosen. Filter content
  on trusted surfaces and retain explicit activation in desktop and legacy integrations.

## Evidence

- `src/shared/export/adapters/PreviewDocumentAdapter.ts` prepares author fields on a clone
  of the document and classifies every metadata field; an unclassified one is treated as
  author HTML and reported (`PreviewDocumentAdapter.spec.ts`).
- `public/app/utils/previewContentPolicy.js` holds the filter, the grant, the trust states
  and the revocation predicate; `previewContentPolicy.test.js` covers them.
- Yjs passes an `origin` to every update. The editor tags its own edits with the
  document's client id, which is what its `Y.UndoManager` tracks (30 of the 31 transactions
  of `YjsStructureBinding.js`); a few run untagged; local undo and redo arrive with the
  undo manager itself; a collaborator's update arrives with the websocket provider
  instance (`public/app/yjs/YjsDocumentManager.js`). The two file importers
  (`ElpxImporter`, `ComponentImporter`) use the client id too, to be undoable.

## Decision

### Interactive browser preview

The web, static and embedded browser editors declare a server or static runtime mode.
They render scripts in an opaque document from the first preview. The shield reports
author scripts. A theme script alone does not display the shield. Installation of an
imported theme is a separate choice. Only a built-in theme can style the editing canvas.
The isolated preview uses the selected theme, including project files. Each refresh
retires the previous document and its message ports.

### Trusted surfaces and filtered preview

Print and the filtered preview use a built-in theme. Before generation, a parser-based
policy removes **active** content from author-controlled fields only: scripts, inline `on*`
handlers, `javascript:` and active `data:` URLs, `srcdoc`, `base`, `meta refresh`, HTML
imports, `form action`, SVG scripts and handlers, active XML processing instructions and a
`</style>` breakout in author CSS. `<object>` and `<embed>` are decided per element: a PDF
or media resource stays, a scriptable document is removed, `<applet>` always is. An iframe
of a provider in `public/app/utils/trustedEmbedHosts.js` keeps a cross-origin sandbox and
plays inline. Official scripts, themes, MathJax and iDevice runtimes are never filtered.
Every same-origin surface (Service Worker preview, the inlined fallback, print preview) is
built with this policy in every state: `createPreviewContentPolicy()` takes no runtime or
project input, so nothing can loosen it.

### Desktop and legacy integrations without a browser mode

When the filter removed something, the preview shows an indicator. Its dialog names the
risk, focuses Cancel, and on confirmation records a grant for the current project in the
current editor session. There are two trust states, `filtered` and `opaque-enabled`. In the
second, the unfiltered snapshot is generated with a report-only policy and shown in a
browser-enforced opaque origin by the transport the runtime can offer
([ADR-55-02](ADR-55-02-serve-the-isolated-preview-by-runtime-transport.md)). If that
transport cannot be established the grant is dropped, the user is told, and the filtered
preview stays. External video inside the isolated document is played by the editor page
([ADR-55-03](ADR-55-03-play-external-media-on-the-trusted-host.md)).

### Revocation in transports that use a grant

`shouldRevokeOnYdocUpdate(origin, documentManager, transaction)` keeps the grant only for
an update positively identified as the author's own edit: the document's client id, an
untagged transaction (`origin` is `null` or `undefined`) or the document's own
`Y.UndoManager`. Everything else revokes: a collaborator's update, the persistence layer,
string-tagged flows such as `'import'`, and any origin this code has never seen. A file
import revokes as well: it carries the client id, so the importers mark their transaction
(`transaction.meta`, `exe-import`), because what a file adds is not what the author had in
front of them when allowing the scripts. Project replacement, explicit disable and the end of
the session revoke as well. Leaving `opaque-enabled` disposes the snapshot or unloads the
inlined document before the next filtered refresh.

### Threat model

Assets: the editor DOM and JavaScript context, Yjs state, session cookies, host LMS
credentials when embedded, editor-origin storage, the user's machine in the desktop app.
Adversary: a malicious project, or a collaborator who adds active content mid-session. In
the isolated document the adversary's script runs and can forge any `postMessage`, so the
editor trusts its two preview frames by window identity, never by `event.origin` (which is
`"null"`), and never mints a scriptable editor-origin blob on request. Out of scope:
network requests made from inside the isolated document, deceptive content, and the trust
model of published exports.

## Consequences

### Positive

- Authors can test scripts and themes in the browser without approving each project.
- No runtime runs author code with the editor's origin.

### Negative

- Trusted surfaces still depend on the filter covering every author-controlled field.
- Refreshing creates a new snapshot. The browser sends the current page and its referenced
  assets to the frame. Legacy transports can upload a complete snapshot.

### Neutral

- Published and exported content keeps author JavaScript and its own delivery model.

## Risks

- A new author-editable field added without classification is caught by the adapter's spec;
  a new same-origin sink elsewhere in the editor (an `innerHTML` of author content) is not.
- The revocation rule relies on remote updates never carrying a local-looking origin. A
  future sync path that applied remote updates untagged would let a grant survive them; the
  enumerated local origins are pinned by a test so a change is visible in review.
- A stale tab or an installed PWA keeps running the code it loaded.

## Validation

- `public/app/utils/previewContentPolicy.test.js`, `PreviewDocumentAdapter.spec.ts`,
  `public/app/workarea/interface/elements/previewPanel.test.js`.
- `preview-active-content.spec.ts` checks first-render isolation in web mode and the
  grant and revocation path for older hosts.
- `preview-active-content-static.spec.ts` covers the shield, detached tabs and remote updates.

## Follow-up work

- Audit the editor's other same-origin render surfaces for author HTML.

## References

- `public/app/utils/previewContentPolicy.js`, `public/app/utils/trustedEmbedHosts.js`,
  `public/app/workarea/interface/elements/previewPanel.js`,
  `src/shared/export/adapters/PreviewDocumentAdapter.ts`
- [Preview architecture](../../development/preview-architecture.md)
