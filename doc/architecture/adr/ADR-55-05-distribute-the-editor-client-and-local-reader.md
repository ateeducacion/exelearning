---
id: ADR-55-05
title: "Distribute the editor client and local reader"
status: Proposed
date: 2026-12-20
tracking_issue: 55
deciders: ["@erseco"]
reviewers: []
related:
  prs: [55]
  changes: [55-browser-preview-isolation]
  adrs: [ADR-55-01, ADR-55-04]
supersedes: []
superseded_by: []
ai_assistance:
  tool: "Codex"
  model: "GPT-6"
---

# ADR-55-05: Distribute the editor client and local reader

## Context

Drive and Nextcloud maintained the same request lifecycle. Omeka used
editor internals to export a project and rebuilt its Playground reader
from Drive.

## Problem

How can hosts share those operations without coupling editor startup to
an integration, a second release cycle or a ZIP decoder?

## Decision drivers

Keep the existing protocol, preserve host storage checks and keep
published content independent of editor upgrades.

## Options considered

- Keep separate clients and rebuild the reader in Drive for Omeka.
- Publish a separate package with its own releases.
- Ship two optional browser modules in the static editor ZIP.

## Evidence

Drive and Nextcloud differ in how the iframe boots. Their save requests,
timeouts and confirmations use the same messages. Omeka accepts the
same binary export. Local packages already use the editor's document
loader and resource resolver.

## Decision

Ship a [client](../../../public/app/embedding/EmbeddingClient.js)
and an independent [local reader](../../../public/app/embedding/PackageReader.js).
The ZIP identifies the version, build and bridge capabilities. Hosts can
copy the modules from one reviewed revision and verify their bytes.
The editor imports neither module on startup.

The client defaults to the host origin. GitHub keeps its app and editor on
separate domains. Its host supplies the exact editor origin at construction,
and the editor trusts the app origin. A message must match both the configured
origin and the editor frame. The course preview remains opaque.

## Consequences

### Positive

A change to the editor's internal document model no longer requires
Omeka to update its save code.

### Negative

The local reader retains the compressed input and decoded entries. Audio
and video stored without compression are parts of the input `Blob`, not
copies. The reader finds them with its own reading of the ZIP directory,
because fflate does not report where an entry is.
Use existing HTTP routes for published media.

### Neutral

Platforms own authentication, permission checks, storage, error messages
and whether a successful confirmation should close the editor.

## Risks

A lost storage response can mean a successful write. The host must check
before retrying. Only the currently displayed editor can confirm a save.

## Validation

The [static test](../../../test/e2e/playwright/specs/embedding-import-static.spec.ts)
compares the manifest to a running frame and exercises a save. The
[reader build test](../../../scripts/build-package-reader.spec.ts)
checks the distributed bytes and bundled license.

## Follow-up work

Verify both modules against the same editor ZIP when updating a host.

## References

- [Embedding protocol and host modules](../../development/embedding.md)
- [Import confirmation](ADR-55-04-confirm-embedded-imports-before-saving.md)
