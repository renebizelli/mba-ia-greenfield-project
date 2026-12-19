---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-19
scope_description: "Video upload (up to 10GB) direct to S3-compatible storage, background processing queue and worker (FFmpeg/ffprobe metadata + thumbnail), unique video URL, streaming with Range, download, and the video status lifecycle."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — receives the `videos` module (draft pre-registration, upload handshake, status, streaming/download endpoints), the queue producer, the worker entrypoint, the migration, and the new services in `compose.yaml` (MinIO, queue broker, worker).
- `next-frontend/` — no screen in this phase scope. The upload protocol (TD-02, TD-03) and the streaming/download contract (TD-07) are `Cross-layer`: they fix the API contract that the frontend consumes in Phase 05. No frontend-only decision here.

_Fixed constraints (not reopened):_ storage is S3-compatible (MinIO local, S3 in production) — this document decides only **how** to use it. Prior decisions inherited: `@nestjs/config` + Joi + `registerAs` namespaces (Phase 01), custom JWT guards, domain exception filter, class-validator (Phase 02).

_Research note:_ the context7 MCP was not available in this session. Library facts were checked against the official docs via web search: NestJS queues page (`@nestjs/bullmq`), AWS S3 multipart limits (5 MiB–5 GiB per part, 1–10,000 parts, no minimum for the last part). Re-check with context7 during `plan-resolve` / `implement`.

---

## TD-01: Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The architecture diagram leaves the Message Queue as TBD. The API publishes one job per uploaded video; a worker consumes it. The choice adds (or not) a new infrastructure service and defines retry, backoff and concurrency features. TD-04, TD-05 and TD-08 depend on it.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq`)
- Redis-backed job queue with an official NestJS integration (`BullModule`, `@InjectQueue`, `@Processor` / `WorkerHost`). Adds a `redis` service to `compose.yaml`.
- **Pros:** Official NestJS docs recipe. Built-in `attempts` + exponential `backoff`, job progress, concurrency per worker, stalled-job recovery, `jobId` for deduplication. Large ecosystem (Bull Board UI).
- **Cons:** New infrastructure dependency (Redis) to run, configure and test. Redis must be persistent (AOF) to not lose jobs on restart.

### Option B: pg-boss (queue on PostgreSQL)
- Job queue stored in PostgreSQL tables, uses `SKIP LOCKED`. No new service: it reuses the `db` container.
- **Pros:** Zero new infrastructure. Jobs are durable and transactional with the same DB (can enqueue in the same transaction that changes the video status). Retry and backoff built in.
- **Cons:** No official NestJS module (manual provider wiring). Polling adds DB load. Smaller community. Does not match the "Message Queue" container of the C4 diagram as a separate service.

### Option C: RabbitMQ (`@nestjs/microservices` transport)
- AMQP broker as a separate service. The worker is a Nest microservice that listens to a queue.
- **Pros:** Real message broker, strong delivery guarantees, dead-letter exchanges, language-agnostic consumers.
- **Cons:** Heavier service. Retry with backoff needs manual DLX/TTL setup. Nest microservices transport is message-oriented, not job-oriented (no progress, no job state to query). More concepts for one job type.

**Recommendation:** **Option A (BullMQ + Redis)** — it is the queue that the official NestJS docs cover, and it gives retry/backoff, concurrency and job state out of the box for a single long job type (video processing). The extra Redis container is a small cost in a project that already runs everything in Docker Compose. Option B is a valid choice if the team prefers zero new infrastructure.

**Decision:** A (recommended option, approved 2026-12-19)

---

## TD-02: Large Upload Protocol (up to 10GB) — contract

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** A 10GB file must not pass through the API process (memory, CPU, request timeouts). The project plan also asks to resume the upload after a connection failure. This decision fixes the handshake between frontend and API, so it is cross-layer.

**Options:**

### Option A: S3 Multipart Upload with presigned part URLs
- API calls `CreateMultipartUpload`, returns `uploadId` + presigned `UploadPart` URLs (batch on request). The browser sends parts (e.g., 16–64 MiB) directly to MinIO/S3, then the API calls `CompleteMultipartUpload` with the ETags. Libs: `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`.
- **Pros:** File never touches the API. Parallel parts and resume (retry only the failed part; `ListParts` restores state). Same code for MinIO and AWS S3. 10GB fits easily (10,000 parts × 5 MiB minimum).
- **Cons:** More steps in the frontend (split file, track ETags). Bucket needs CORS that exposes the `ETag` header. Abandoned uploads need cleanup (`AbortMultipartUpload` / lifecycle rule).

### Option B: tus protocol (tusd server in front of S3)
- A `tusd` container receives resumable uploads (tus protocol) and stores them in S3. Frontend uses `tus-js-client`/Uppy. API receives a hook when the upload ends.
- **Pros:** Standard resumable protocol, mature clients, resume is automatic.
- **Cons:** One more service in the data path (all 10GB go through `tusd`). Hook integration for auth and draft creation. More infrastructure than Option A for the same result.

### Option C: Single presigned PUT
- API returns one presigned `PutObject` URL; browser uploads the whole file in one request.
- **Pros:** Simplest flow (one URL, one request).
- **Cons:** S3 single PUT limit is 5 GiB — it does not support 10GB. No resume: a failure restarts the full upload. **Does not meet the capability.**

**Recommendation:** **Option A (S3 Multipart with presigned part URLs)** — the only option that meets 10GB + resume without the file passing through any of our services, and it uses only the S3 API that both MinIO and AWS support.

**Decision:** A (recommended option, approved 2026-12-19)

---

## TD-03: Draft Creation and Upload-Completion Signal

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** The video must exist as a draft when the upload starts, and processing must start when the upload ends. With direct upload (TD-02), the API does not see the bytes, so it needs a signal that the file is complete. Depends on TD-02.

**Options:**

### Option A: Client calls "complete" on the API
- `POST /videos` (start) creates the draft + multipart upload. `POST /videos/:id/upload/complete` (with part ETags) makes the API call `CompleteMultipartUpload`, check the object (`HeadObject`), change status to `processing` and enqueue the job.
- **Pros:** API stays in control: auth, ownership and size check in one place. Synchronous, simple to test (e2e with MinIO). No storage-specific configuration.
- **Cons:** If the client closes after the last part but before "complete", the upload stays unfinished (needs cleanup of stale drafts).

### Option B: Storage event notification (MinIO/S3 bucket notification)
- The bucket sends an `ObjectCreated` event (MinIO webhook/AMQP/Redis target; S3 → SQS/EventBridge) and the API or worker reacts to it.
- **Pros:** Processing starts even if the client disappears after the upload.
- **Cons:** Configuration differs between MinIO and AWS (breaks portability). Client must still call the API to complete the multipart upload (TD-02 Option A), so the event adds a second path for the same thing. Harder to test.

**Recommendation:** **Option A (client calls complete)** — the multipart flow already needs an API call to complete the upload, so this call is the natural place to change status and enqueue. It keeps the solution portable between MinIO and S3.

**Decision:** A (recommended option, approved 2026-12-19)

---

## TD-04: Worker Runtime and Code Location

**Scope:** Repo-wide

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** The C4 diagram has a separate "Video Worker (FFmpeg)" container. The worker updates the same `videos` table and storage as the API. This decides where its code lives and how the container runs — it touches `compose.yaml`, Dockerfiles and the Nest project layout. Depends on TD-01.

**Options:**

### Option A: Same `nestjs-project/` codebase, separate entrypoint and container
- A second entrypoint (e.g., `src/worker.ts`) boots a Nest application context with only the worker module (no HTTP). A `video-worker` service in `compose.yaml` uses the same code with an image that has FFmpeg installed.
- **Pros:** Reuses entities, config namespaces, storage service and migrations — no duplicated types. One test setup, one lint/tsc. Scales separately from the API (own container, own concurrency).
- **Cons:** Worker image is bigger (FFmpeg). Module boundaries must stay clean so the worker does not boot HTTP modules.

### Option B: Separate subproject (e.g., `video-worker/`)
- A new Node project with its own `package.json`, consumes the queue and writes to DB/storage.
- **Pros:** Strong isolation; worker can use another runtime later.
- **Cons:** Duplicates the Video entity, DB config and storage client (or needs a shared package / monorepo tooling). Two test suites and toolchains for one job type.

### Option C: Processor inside the API process
- The `@Processor` runs in the `nestjs-api` container.
- **Pros:** Simplest — no new container.
- **Cons:** FFmpeg CPU load competes with HTTP requests. Does not match the C4 diagram (separate worker). **Goes against "sem impacto na performance".**

**Recommendation:** **Option A (same codebase, separate entrypoint/container)** — it matches the C4 diagram (separate container) and keeps one source of truth for entities and config, which the Single Responsibility and Type Safety principles favor.

**Decision:** A (recommended option, approved 2026-12-19)

---

## TD-05: FFmpeg/ffprobe Invocation and Input Access

**Scope:** Backend

**Capability:** Transversal — covers: "Processamento automático do vídeo após upload (extração de duração e metadados)", "Geração automática de thumbnail a partir de um frame do vídeo"

**Context:** The worker must read duration/metadata (ffprobe) and extract one frame (ffmpeg) from a file of up to 10GB stored in MinIO/S3. Two sub-choices are linked: how the worker reaches the file and how it calls the binaries. Depends on TD-04.

**Options:**

### Option A: Binaries via `child_process.spawn`, input from a presigned GET URL
- Worker generates a short-lived presigned GET URL and passes it as input: `ffprobe -print_format json -show_format -show_streams <url>` and `ffmpeg -ss <t> -i <url> -frames:v 1 thumb.jpg`. FFmpeg uses HTTP Range to read only the parts it needs. Thumbnail is uploaded to storage.
- **Pros:** No 10GB copy to local disk. No wrapper dependency; JSON output of ffprobe is typed by our code. Fast: probe and seek read only headers and a few MB.
- **Cons:** Files with the `moov` atom at the end need extra range reads (still works). We write our own small wrapper and error parsing.

### Option B: Download to a temp volume, then run the binaries
- Worker streams the object to a local temp file, runs ffprobe/ffmpeg on it, deletes it.
- **Pros:** Simple and robust for any container format; local seeks are fast.
- **Cons:** Needs disk space for 10GB per concurrent job and time to copy it. Cleanup on failure is required.

### Option C: `fluent-ffmpeg` wrapper
- Node wrapper that builds FFmpeg commands with a fluent API (works with Option A or B input).
- **Pros:** Less command-string code; `ffprobe()` helper.
- **Cons:** The project is archived/deprecated upstream (no maintenance). Adds a dependency for two simple commands.

**Recommendation:** **Option A (spawn + presigned GET URL)** — it avoids copying 10GB per job and avoids an unmaintained wrapper; the two commands are small enough to own. Option B is the fallback if a format fails over HTTP.

**Decision:** A (recommended option, approved 2026-12-19)

---

## TD-06: Unique Video URL Identifier

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Each video needs a short public id for its URL (`/watch/<id>`) that never conflicts. The format is a contract between API routes and frontend routes.

**Options:**

### Option A: Random base62/base64url short id (11 chars) + unique constraint
- Generate the id with `crypto.randomBytes` (≈64 bits), store it in a `UNIQUE` column, retry on the rare collision. UUID stays as the internal primary key.
- **Pros:** Short, URL-safe, not guessable (unlisted videos in Phase 04 need this). No new dependency. Collision is practically impossible and the DB constraint guarantees it.
- **Cons:** Needs a retry path on unique violation (tiny code).

### Option B: Use the UUID primary key in the URL
- **Pros:** Zero extra code; already unique.
- **Cons:** Long URL (36 chars). Does not meet "URL curta" in the plan's attention points.

### Option C: Encoded sequential id (Sqids/Hashids)
- Encode an auto-increment integer to a short string.
- **Pros:** Very short; no collision by design.
- **Cons:** Reversible/enumerable — bad for unlisted videos. Adds a dependency and needs a sequential id column.

**Recommendation:** **Option A (random 11-char id + UNIQUE)** — short and safe for the unlisted visibility planned in Phase 04, with the database as the final guarantee of uniqueness.

**Decision:** A (recommended option, approved 2026-12-19)

---

## TD-07: Streaming and Download Delivery

**Scope:** Cross-layer

**Capability:** Transversal — covers: "Reprodução via streaming (sem necessidade de download completo)", "Download do vídeo pelo usuário"

**Context:** The player must start without the full file (HTTP Range / 206 Partial Content) and the user must be able to download. The C4 diagram says the frontend "streams from Object Storage". This fixes which URL the frontend uses.

**Options:**

### Option A: API returns a short-lived presigned GET URL (redirect or JSON)
- `GET /videos/:id/stream` → 302 to a presigned URL (or returns it in JSON). Storage serves Range/206 natively. Download uses the same with `ResponseContentDisposition=attachment; filename=...`.
- **Pros:** Bytes never pass through the API. Range/206, seeking and caching handled by MinIO/S3 (and a CDN later). API still checks status/visibility before signing.
- **Cons:** URL expires — the player must get a new one for very long sessions. Storage host must be reachable from the browser (in Docker, a public endpoint for MinIO different from the internal `minio` host).

### Option B: API proxies the stream with Range support
- API reads the `Range` header, calls `GetObject` with the same range and pipes the body with status 206.
- **Pros:** Single public origin; full control (auth per request, counting views).
- **Cons:** All video traffic goes through the API — CPU, memory and bandwidth cost, against the "no impact" goal. We implement Range parsing and edge cases.

### Option C: Adaptive streaming (HLS) generated by the worker
- Worker transcodes to HLS segments; player uses `hls.js`.
- **Pros:** Adaptive bitrate, best playback quality.
- **Cons:** Heavy transcoding (time and storage ×N). Outside the phase scope: the plan asks for streaming without full download, which Range already gives.

**Recommendation:** **Option A (presigned GET URL)** — it gives Range/206 streaming and download with no load on the API and matches the C4 diagram. Note the dependency: the signer must use a browser-reachable endpoint (separate public endpoint config from the internal `minio` service name).

**Decision:** A (recommended option, approved 2026-12-19)


**Revisions:**
- 2026-12-19 — NestJS returns the presigned stream/download URL in JSON (no 302); the BFF Route Handler passes it to the browser, which then talks to storage directly. The upload handshake (`POST /videos`, `.../upload/complete`) also goes through BFF Route Handlers; only part uploads and media bytes go direct to storage. Rationale: aligns with inherited strict BFF (next-frontend-config-base/TD-03); resolves ICC-1.
---

## TD-08: Video Status Lifecycle and Processing Failure Policy

**Scope:** Backend

**Capability:** Transversal — covers: "Pré-cadastro automático do vídeo como rascunho ao iniciar o upload", "Processamento automático do vídeo após upload (extração de duração e metadados)"

**Context:** The video moves through states: draft (upload in progress) → processing → ready, or error. Processing can fail (corrupt file, transient storage error). The states are shared by API, worker and (later) frontend. Phase 04 adds the publication flow; this phase covers only upload/processing states. Depends on TD-01 and TD-03.

**Options:**

### Option A: Explicit enum + queue retries, then terminal `failed`
- Column `status` (Postgres enum): `draft` → `processing` → `ready` | `failed`, plus `failure_reason`. Job uses `attempts: 3` with exponential backoff; on the last failure the worker sets `failed`. Permanent errors (invalid media from ffprobe) skip retries. Worker updates are idempotent (guarded by current status). Stale `draft` uploads are aborted by a cleanup rule.
- **Pros:** Clear state machine for all consumers. Transient errors recover by themselves; broken files stop fast. User sees why it failed.
- **Cons:** Needs a classification of permanent vs transient errors and a stale-draft cleanup.

### Option B: Enum without retries (fail fast)
- Same states; any error sets `failed` at once. User re-uploads.
- **Pros:** Simplest worker logic.
- **Cons:** A transient MinIO/network error forces a 10GB re-upload. Poor user experience.

### Option C: Separate upload and processing status columns
- `upload_status` and `processing_status` as two fields.
- **Pros:** Fine-grained detail.
- **Cons:** Invalid combinations become possible; more complex queries for Phase 04 lists. No real gain for this scope.

**Recommendation:** **Option A (single enum + bounded retries, then `failed`)** — one state machine is easy for API, worker and frontend; bounded retries protect the user from re-uploading 10GB because of a temporary error.

**Decision:** A (recommended option, approved 2026-12-19)

---

## TD-09: Bucket Access Model and Storage Configuration Contract

**Scope:** Repo-wide

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Videos and thumbnails live in MinIO/S3. The access model and the canonical environment keys appear in Joi schema, `compose.yaml`, `.env.example` and the storage service (cross-component). Linked to TD-07 (public endpoint for presigned URLs).

**Options:**

### Option A: Private bucket(s), all access by presigned URLs
- One private bucket (prefixes `videos/`, `thumbnails/`) or two private buckets. Keys: `STORAGE_ENDPOINT` (internal, `http://minio:9000`), `STORAGE_PUBLIC_ENDPOINT` (browser), `STORAGE_REGION`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_BUCKET`, `STORAGE_FORCE_PATH_STYLE=true`. A `createbuckets` init container sets the bucket and CORS.
- **Pros:** Nothing is public by accident; drafts and unlisted videos stay protected. Same model in AWS.
- **Cons:** Thumbnails also need signed URLs (or a later CDN), which adds signing calls on lists.

### Option B: Private video bucket + public-read thumbnail bucket
- Videos as in Option A; thumbnails in a bucket with anonymous read.
- **Pros:** Thumbnails served by plain URL — simpler lists (Phase 04/07), cacheable.
- **Cons:** Thumbnails of drafts/unlisted videos become reachable if the key is known. Two policies to maintain.

**Recommendation:** **Option A (private + presigned)** — protects drafts and unlisted content by default; the signing cost on lists is small and a CDN can replace it later.

**Decision:** A (recommended option, approved 2026-12-19)

---

## TD-10: Upload Acceptance Policy (size limit, formats, part size)

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** Added after `/plan-validate` raised MD-1. The API never sees the bytes (TD-02), so it must decide where it enforces the 10GB limit and the accepted formats, and who fixes the multipart part size. The values are shared by the API DTO (`POST /videos`), the frontend uploader (splits the file), the "complete" check (TD-03) and the worker's permanent-error rule (TD-08). There is no transcoding in this phase (TD-07 serves the original file), so only formats that browsers can play natively make sense. S3 limits: parts of 5 MiB–5 GiB, at most 10,000 parts, no minimum for the last part.

**Options:**

### Option A: Layered checks — declared metadata, then `HeadObject`, then ffprobe
- `POST /videos` validates the declared `size` (1 byte ≤ size ≤ 10 GiB = 10,737,418,240 bytes) and the declared MIME type / extension against an allowlist (`video/mp4`, `video/webm`, `video/quicktime`). The server fixes the part size (e.g., 64 MiB → at most 160 parts for 10 GiB) and returns `partSize` + `partCount`. At "complete", `HeadObject` checks that the real size equals the declared size (mismatch → abort upload, status `failed`). The worker's ffprobe is the final check: no video stream or an unsupported container → permanent failure, no retry (TD-08).
- **Pros:** Rejects bad uploads before 10GB travel (cheap early fail). The real size is checked at the storage, so a lying client cannot bypass the limit. Server-owned part size keeps the frontend simple and stays far from the 10,000-part cap.
- **Cons:** Three check points to implement and test. The declared MIME type is only a hint until ffprobe runs.

### Option B: Worker-only validation (ffprobe)
- The API accepts any declared size/type; the worker validates with ffprobe and marks invalid files `failed`. Size is checked only by `HeadObject` in the worker.
- **Pros:** One check point; simplest API.
- **Cons:** A user can upload 10GB+ of an invalid file before any rejection — wastes bandwidth and storage, and goes against "sem impacto na performance". No early feedback in the UI.

### Option C: Option A + magic-bytes check at "complete"
- Same as A, plus at "complete" the API reads the first bytes of the object (ranged `GetObject`, e.g., 64 KB) and checks the container signature (`ftyp` for MP4/MOV, EBML for WebM) before it enqueues the job.
- **Pros:** Rejects a renamed non-video file before a worker slot is used.
- **Cons:** Extra code for a case that ffprobe already catches a few seconds later; duplicates the worker's responsibility.

**Recommendation:** **Option A (layered checks)** — it rejects bad uploads early on the declared metadata, enforces the real limit with `HeadObject` before any processing, and leaves deep media validation to ffprobe, which the worker already runs (TD-05). Allowlist MP4, WebM and MOV, because the original file is streamed without transcoding (TD-07). Option C adds little over ffprobe.

**Decision:** A (layered checks, approved 2026-12-19)

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Queue Technology | A — BullMQ + Redis (`@nestjs/bullmq`) | A |
| TD-02 | Cross-layer | Large Upload Protocol — contract | A — S3 Multipart with presigned part URLs | A |
| TD-03 | Cross-layer | Draft Creation and Upload-Completion Signal | A — Client calls "complete" on the API | A |
| TD-04 | Repo-wide | Worker Runtime and Code Location | A — Same codebase, separate entrypoint/container | A |
| TD-05 | Backend | FFmpeg/ffprobe Invocation and Input Access | A — `spawn` + presigned GET URL | A |
| TD-06 | Cross-layer | Unique Video URL Identifier | A — Random 11-char id + UNIQUE | A |
| TD-07 | Cross-layer | Streaming and Download Delivery | A — Presigned GET URL (Range/206 by storage) | A |
| TD-08 | Backend | Video Status Lifecycle and Failure Policy | A — Single enum + bounded retries → `failed` | A |
| TD-09 | Repo-wide | Bucket Access Model and Storage Config Contract | A — Private bucket(s) + presigned URLs | A |
| TD-10 | Cross-layer | Upload Acceptance Policy (size, formats, part size) | A — Layered checks (declared → HeadObject → ffprobe) | A |
