# ADR-0207: Short-lived read grants for verified immutable 3D scene originals

- **Status:** Accepted
- **Date:** 2026-12-09
- **Context:** Buffered 3D Scene Playback (`docs/plans/archive/1796800264_scene-buffered-playback.md`, Phase 3)

## Context

Each 3D scene frame requires 1 point cloud original (~400 KiB) plus up to 6 camera originals (~140 KiB each), or 28 originals/s at 4 fps for a single viewer.

Server-Timing profiling on localhost (`127.0.0.1:8000`) showed that a single camera original download took 154–249 ms TTFB, of which ~125–155 ms was spent in three full PostgreSQL authorization/recheck transactions (`authorize_original`, `recheck1`, `recheck2`) plus two durable physical I/O permit commits (`storage_access.acquire` and `settle`), while the actual S3/MinIO transfer and SHA-256 verification took 10–45 ms. Even with warm process-local caching, a single uvicorn worker sustained only ~17 originals/s, below the 28 originals/s target and above the 50 ms TTFB target.

## Decision

When `/api/v1/tasks/{task_id}/point-cloud/manifest` authorizes an actor and resolves the task's verified immutable originals in `original_binary.public_identities(...)`, the API records a bounded, process-local, short-lived read grant (TTL = 30 s, bounded LRU) keyed by `(actor_id, resource_kind, task_id, link_id, content_id, sha256)` holding the already-resolved `OriginalSource` and `read_plan` (including `location_id` and `maintenance_revision`).

On a subsequent authenticated `GET /api/v1/files/tasks/{task_id}/[links/{link_id}/]original?content_id=...&sha256=...` request:

1. Standard FastAPI authentication (`get_current_user` + `require_scopes("tasks:read")`) still runs on every request.
2. If a matching, unexpired grant exists for the authenticated `actor.id`, exact `resource`, exact `expected_content_id`, and exact `expected_sha256` — and the object is an immutable managed original (`size_bytes <= 4 MiB`, non-fixture) — the handler verifies the live storage gate state and `maintenance_revision` via one lightweight read (`storage_access.check(..., lock=False)`).
3. If the gate is active and `revision == grant.maintenance_revision`, the handler serves the verified bytes directly through `VerifiedOriginalCache` (in-memory `BytesIO` for objects ≤ 4 MiB; on cache miss, fetches from object storage and verifies exact byte length and full SHA-256 digest before serving or caching).
4. If no grant exists, the grant is expired, the actor/content/sha256 does not match, or the storage gate revision changed, the handler falls back transparently to the full strict `original_binary.snapshot(...)` path.

## Consequences

- **Integrity preserved:** Every cold read from object storage still verifies exact byte count and full SHA-256 digest against the database-recorded `expected_sha256`. Content identity is immutable.
- **Maintenance fence preserved:** Live storage gate checks run on every request; entering maintenance or bumping `maintenance_revision` immediately invalidates grants and falls back to the strict gate check.
- **Bounded revocation window:** Project/task membership revocation for an already-fetched manifest frame takes effect within at most 30 s (the grant TTL), while account/session/token revocation takes effect immediately via `get_current_user`.
- **No API or SDK contract change:** Existing `/original?content_id=...&sha256=...` URLs and all strict `test_original_binary.py` invariants remain unchanged.
