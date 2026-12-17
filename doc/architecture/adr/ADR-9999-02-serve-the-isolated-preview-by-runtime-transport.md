---
id: ADR-9999-02
title: "Serve the isolated preview by the transport each runtime can isolate"
status: Proposed
date: 2026-12-14
tracking_issue: 9999
deciders:
  - "@erseco"
reviewers: []
related:
  prs: [2199, 2620]
  changes: []
  adrs: [ADR-9999-01, ADR-9999-03]
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Claude Code, Codex"
  model: "claude-fable-5-2, GPT-6"
---

# ADR-9999-02: Serve the isolated preview by the transport each runtime can isolate

## Context

Once a user enables author active content, the unfiltered snapshot has to run in an origin
that cannot reach the editor
([ADR-9999-01](ADR-9999-01-filter-the-preview-by-default-and-isolate-enabled-author-content.md)).
The default transport cannot deliver that: a frame sandboxed without `allow-same-origin` is
never controlled by a Service Worker. eXeLearning runs in four shapes with different means:
a web server, an editor embedded in an LMS or CMS, a static bundle or PWA with no backend,
and the Electron desktop app, whose editor window holds a preload bridge to the main
process.

## Problem

Which transport gives each runtime a browser-enforced opaque origin for the enabled
preview, and what do the transports share so that they cannot drift apart?

## Decision drivers

- Browser-enforced isolation that also holds when a snapshot URL is opened on its own.
- No new deployment requirement: no extra domain, DNS entry or certificate.
- The capability is the authorization. The serving path reads and sets no cookie.
- One sandbox definition for the iframe attribute and every response header.
- Fail closed where a runtime cannot isolate.

## Options considered

- **A separate preview origin.** Rejected: it adds an operational dependency to every
  deployment, a static bundle is a single origin by contract, and a subdomain is still
  same-site. The `sandbox` attribute already yields an opaque origin.
- **A sandboxed frame on the Service Worker's URL, or on an editor-minted `blob:` URL.**
  Rejected by measurement: the Service Worker does not control such a frame, relative URLs
  do not resolve against a `blob:` document, and an opaque document cannot fetch `blob:`
  URLs the editor minted.
- **The inlined `srcdoc` transport in the desktop app too.** Rejected: it inherits the
  inlining limits where a served snapshot is available.
- **One opaque transport per runtime, over one sandbox contract.** Chosen.

## Evidence

- `test/e2e/playwright/specs/preview-srcdoc-isolation.spec.ts` measures, with a same-origin
  control, that a sandboxed `srcdoc` document has `window.origin === "null"`, cannot reach
  its parent, storage or the Service Worker, and cannot fetch a `blob:` URL of the parent.
- An author `image/svg+xml`, XML or XHTML file runs its script when opened on its own, and
  `X-Content-Type-Options: nosniff` does not change that: they are scriptable types.
- `test/e2e/electron/preview-scheme.spec.ts` shows the enabled desktop preview on
  `preview://{id}` with `window.origin === "null"`, no `electronAPI` in the frame or in a
  window opened from it, an unreadable editor-origin IndexedDB sentinel, and a `404` once
  disabled.

## Decision

| Runtime | Default | Enabled (`PREVIEW_TRANSPORTS`) |
|---|---|---|
| Web / server | Service Worker, filtered | `self-hosted-opaque`: snapshot on eXe's capability URL |
| Embedded in an LMS/CMS | Service Worker, filtered | `embedded-opaque`: snapshot on the host's capability routes |
| Static bundle / PWA | Service Worker, filtered | `srcdoc-opaque`: one inlined document, no server |
| Electron | Service Worker, filtered | `electron-opaque`: snapshot on `preview://{id}`, served by the main process |
| Electron, preload without the bridge | Service Worker, filtered | `electron-blocked`: enabling is refused |

`resolvePreviewTransport()` in `public/app/utils/previewContentPolicy.js` is the only place
that decides. The runtime decides, never the content, and there is no fallback between
rows.

**The sandbox.** Every enabled preview is an iframe with `allow-scripts allow-forms
allow-popups allow-downloads allow-presentation allow-popups-to-escape-sandbox` and never
`allow-same-origin`. `src/shared/security/previewSandbox.ts` owns the list; the client
constant, the Electron module and the fixture host plugins copy
(`test/fixtures/preview-policy/v1.json`) are each asserted equal to it, because the
effective sandbox is the intersection of attribute and header.
`allow-popups-to-escape-sandbox` lets a link the author wrote open an ordinary tab; that tab
holds no editor credentials and is nothing the user could not open by hand.

**Capability snapshot (web/server; embedded hosts implement the same contract).**
`POST /api/preview-snapshot` (authenticated, cross-site requests refused) creates or
replaces a ZIP snapshot and returns `{ previewId, previewUrl }`; `DELETE` removes it; only
its owner may do either. `GET /preview-snapshot/{id}/*` is authless and cookieless: the
128-bit random id is the credential. Every response carries `nosniff`,
`Referrer-Policy: no-referrer`, a `Permissions-Policy` and `Access-Control-Allow-Origin: *`,
which is sound only because nothing there is authenticated. Every scriptable type (HTML,
XHTML, SVG, XML, PDF) is served `no-store` with `Content-Security-Policy: sandbox <tokens>`,
so a snapshot URL opened on its own stays opaque; other files revalidate with an `ETag`
that includes a publish counter and accept single byte ranges. Snapshots live in memory: 30
minutes idle, 8 hours at most, two per user, bounded by `MAX_UPLOAD_SIZE` and a file count.
No resource directive is sent
([ADR-9999-01](ADR-9999-01-filter-the-preview-by-default-and-isolate-enabled-author-content.md)).

**Static bundle and PWA.** Set the sandbox before loading a page through `srcdoc`.
Inline styles, scripts, iDevice templates and small resources. For media and large assets,
a one-use port sends the page and its blobs to the verified opaque frame, where the
browser can create usable object URLs. Only the resources referenced on that page are
sent. A detached preview uses a trusted static host with its own sandbox and no opener.
Only the intended frame can request navigation and inert document display. Blocking
author content closes these tabs. The filtered viewer supports single media byte ranges.

**Electron.** `preview` is registered as a `standard`, `secure` scheme without Service
Workers or CORS, so `preview://{id}` is an origin distinct from `app://localhost` by scheme
and host; the sandbox makes the document opaque on top. The main process serves one
in-memory snapshot per window with the same headers and sandbox CSP
(`app/preview-snapshot-scheme.js`) and drops it with the window. Every `ipcMain`
registration goes through `guardIpcMain` (`app/ipc-sender-guard.js`): the sender must be
the main frame of a window loaded from `app://localhost`, which covers a compromised
preview process addressing channels directly. A `preview://` target is opened by the main
process in a sandboxed window **without the preload**, confined to the scheme; anything
else the preview tries to open that is not an external link is denied. A preload that lacks
`electronAPI.previewSnapshot` resolves to `electron-blocked`.

## Consequences

### Positive

- An origin boundary in every runtime, with no deployment requirement.
- One snapshot client (`EmbeddedPreviewSnapshot`) for hosts and the editor.
- Every IPC channel of the desktop app is sender-checked, whatever the preview does.

### Negative

- While enabled, each refresh re-uploads, re-sends over IPC or re-inlines the snapshot.
- In the inlined transport, PDF embeds become links and
  what a script fetches at run time by relative URL (MathJax's components, for example) is
  not there to fetch.
- The desktop scheme answers a `Range` request with the whole file.
- Snapshots do not survive a server restart; the next refresh recreates them.

### Neutral

- The default preview stays filtered in every runtime.

## Risks

- A host that adds `allow-same-origin`, or serves a scriptable type without the sandbox
  CSP, reopens the exposure. The fixture exists so that a host tests its own policy.
- Adding `allowServiceWorkers` or `corsEnabled` to the `preview` scheme, or a window-open
  branch that gives a preview opener a preload-bearing window, widens what author content
  can do in the desktop app.

## Validation

- `src/shared/security/previewSandbox.spec.ts`, `src/routes/preview-snapshot.spec.ts`,
  `src/services/preview-snapshot-store.spec.ts`,
  `test/integration/preview-trust-boundary.spec.ts`.
- `app/preview-snapshot-scheme.spec.ts`, `app/ipc-sender-guard.spec.ts`,
  `test/e2e/electron/preview-scheme.spec.ts`.
- `test/e2e/playwright/specs/preview-active-content.spec.ts` (server),
  `preview-active-content-static.spec.ts` (built static bundle),
  `preview-srcdoc-isolation.spec.ts` (browser facts).

## Follow-up work

- Honour single byte ranges on `preview://` for large local media.

## References

- `public/app/utils/previewContentPolicy.js`,
  `public/app/workarea/interface/elements/preview/`, `src/routes/preview-snapshot.ts`,
  `src/services/preview-snapshot-store.ts`, `app/main.js`
- [Preview architecture](../../development/preview-architecture.md),
  [embedding](../../development/embedding.md)
- [HTML: the sandboxed origin browsing context flag](https://html.spec.whatwg.org/multipage/browsers.html#sandboxed-origin-browsing-context-flag),
  [Electron: validate the sender of all IPC messages](https://www.electronjs.org/docs/latest/tutorial/security#17-validate-the-sender-of-all-ipc-messages)
