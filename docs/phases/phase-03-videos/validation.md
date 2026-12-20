---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-19T15:57:58.669133900-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-19T15:57:58.419508200-03:00"
issues:
  - id: AMB-1
    status: resolved
    summary: "Who can stream/download a video in Phase 03 (owner only vs anyone)?"
    resolved_by: clarification
  - id: AMB-2
    status: resolved
    summary: "Which S3 endpoint signs URLs for the worker vs the browser?"
    resolved_by: clarification
  - id: MD-1
    status: resolved
    summary: "No TD for upload acceptance policy (size limit, formats, validation)"
    resolved_by: phase-03-videos/TD-10
  - id: ICC-1
    status: resolved
    summary: "TD-07 302 redirect from NestJS conflicts with strict BFF"
    resolved_by: phase-03-videos/TD-07
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

## Resolved Issues

- **MD-1** _(resolved_by phase-03-videos/TD-10)_ — No TD for upload acceptance policy (size limit, formats, validation).
- **AMB-1** _(resolved_by clarification)_ — Phase 03 access rule: only the owner can stream or download, and only for videos with status `ready`. No public or anonymous access in this phase; Phase 04 opens access through visibility.
- **AMB-2** _(resolved_by clarification)_ — Two S3 clients: internal endpoint (`minio:9000`) for the worker and server-side calls; `STORAGE_PUBLIC_ENDPOINT` only to sign URLs handed to the browser.
- **ICC-1** _(resolved_by phase-03-videos/TD-07)_ — Revision on TD-07: presigned URL returned in JSON via the BFF (no 302); upload handshake goes through BFF Route Handlers.
