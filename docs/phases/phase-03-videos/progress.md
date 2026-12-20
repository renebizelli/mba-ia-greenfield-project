# phase-03-videos — Progress

**Status:** completed
**SIs:** 11/11 completed

### SI-03.1 — Infra: Configurar storage e fila no ambiente
- **Status:** completed
- **Tests:** 13 passing (`src/config/env.validation.integration-spec.ts`)
- **Observations:**
  - Official MinIO images are no longer pullable from Docker Hub or quay.io (pull access denied / 401). Used `cgr.dev/chainguard/minio:latest` (MinIO server + `mc`) for both `minio` and `createbuckets`; Chainguard free tier publishes only `latest`, so the tag is not pinned. TD-09 (MinIO) still holds; only the image source changed.
  - CORS: MinIO community has no per-bucket CORS via `mc`; set `MINIO_API_CORS_ALLOW_ORIGIN=*` on the server instead (ETag is returned by the S3 API). Plan text said "CORS with ExposeHeaders: ETag" on the bucket — verify in SI-03.6 E2E with a browser-like PUT.
  - `.env` did not exist; created it from `.env.example`. Compose now reads it, and the example's `MAIL_FROM="StreamTube" <noreply@...>` breaks Compose parsing (`unexpected character "<"`). Fixed only in the local `.env`; `.env.example` still has the broken value (out of scope — follow-up).
  - Pre-existing: `npm run lint` had 2 errors in `env.validation.integration-spec.ts` (unsafe `any` on `value`); fixed while extending that file. Prettier reports CRLF-only issues in 9 files from the Windows checkout (out of scope).
  - Started the environment by stopping the `gigfy-postgres` container (port 5432), with the user's approval.

### SI-03.2 — Implementar StorageService (S3 compatível)
- **Status:** completed
- **Tests:** 7 passing (`storage.service.integration-spec.ts` 6, `storage.module.spec.ts` 1)
- **Observations:**
  - context7 was not available; used `@aws-sdk/client-s3` / `@aws-sdk/s3-request-presigner` `^3.1194.0` (installed) with the stable v3 command + `getSignedUrl` API.
  - `presignGet` with `downloadFilename` emits RFC 6266 `attachment; filename="<ascii>"; filename*=UTF-8''<encoded>` so non-ASCII names survive.
  - Test note: URLs signed by the public client point to `localhost:9000`, which the API container cannot reach. The integration test sends the part PUT to `minio:9000` with the signed `Host` header (`http.request`, because `fetch` drops `Host`). The real browser path is covered by the SI-03.6 E2E spec.

### SI-03.3 — Criar entidade Video e migration
- **Status:** completed
- **Tests:** 10 passing (`video.entity.integration-spec.ts` 5, `short-id.util.spec.ts` 3, `migrations.integration-spec.ts` 2); affected suites `src/auth`, `src/channels`, `src/users` 111 passing
- **Observations:**
  - Migration `1797711251253-CreateVideos` generated and reviewed; `migration:revert` + `migration:run` via CLI both succeed. Timestamps use `timestamptz` per the Data Model (older tables use `timestamp`).
  - `size_bytes` (bigint) and `duration_seconds` (numeric) use a transformer so they read back as JS numbers.
  - `Channel` now has `@OneToMany` to `Video`, so every test that lists entities by hand (`ALL_ENTITIES` in 10 spec files) now includes `Video`; `cleanAllTables` also deletes `videos`.
  - Pre-existing bug fixed in `migrations.integration-spec.ts`: it dropped tables but not enum types, so it failed whenever `verification_tokens_type_enum` already existed. It now drops managed enums too.
  - First run of `auth.service.integration-spec.ts` inside the batch timed out in `beforeAll` (5 s cold start); the same file alone passes 25/25. Watch for this flake in the full suite.
  - Pre-existing, out of scope: ESLint errors in `src/auth/**` specs and `src/test/create-test-data-source.ts` (`Function` type), so `npm run lint` is already red on `dev`. Follow-up.

### SI-03.4 — Infra: Configurar fila de processamento (BullMQ)
- **Status:** completed
- **Tests:** 4 passing (`video-processing.producer.integration-spec.ts` 3, `queue.module.spec.ts` 1)
- **Observations:**
  - Installed `@nestjs/bullmq@^11.0.5` + `bullmq@^5.81.6`. The latest `@nestjs/bullmq` 12.x ships ESM-only and Jest (CommonJS) cannot load it; 11.x is the line for NestJS 11. bullmq 5 matches it (bullmq 6 also changed the Queue API: no `client` getter).
  - context7 was not available; checked the APIs against the installed type definitions.
  - The integration test calls `queue.obliterate({ force: true })` on the `video-processing` queue in the shared dev Redis (same pattern as DB truncation in the DB suites).

### SI-03.5 — Implementar fluxo de upload no VideosService
- **Status:** completed
- **Tests:** 14 passing (`videos.service.spec.ts` 11, `videos.service.integration-spec.ts` 3)
- **Observations:**
  - The 5 phase exceptions (`VIDEO_NOT_FOUND`, `VIDEO_NOT_UPLOADABLE`, `UPLOAD_INCOMPLETE`, `UPLOAD_SIZE_MISMATCH`, `VIDEO_NOT_READY`) are in `domain.exception.ts`; `VIDEO_NOT_READY` is used from SI-03.7.
  - Upload policy constants live in `src/videos/videos.constants.ts` (10 GiB, 64 MiB parts, mime allowlist, storage key helpers); SI-03.6 DTOs reuse them.
  - `presignParts` with a part number above `partCount` throws `BadRequestException` (400 validation error, per API Contracts); the Error Catalog has no domain code for it.
  - `UPLOAD_INCOMPLETE` maps the S3 errors `InvalidPart`, `InvalidPartOrder` and `EntityTooSmall`. `abortUpload` ignores `NoSuchUpload`.
  - `createDraft` reads the caller's channel through the `Channel` repository (read-only lookup); if this grows, move it to a `ChannelsService.findByUserId`.

### SI-03.6 — Expor endpoints de upload
- **Status:** completed
- **Tests:** 8 passing (`test/videos-upload.e2e-spec.ts` 7 — all scenarios of `nestjs-project/specs/videos-upload.plan.md`; `videos.module.spec.ts` 1)
- **Observations:**
  - Response bodies use DTO classes (`video-upload-responses.dto.ts`) so the `@nestjs/swagger` CLI plugin documents them; request DTOs reuse `videos.constants.ts`.
  - Shared E2E helpers in `test/support/videos-e2e.helpers.ts`: `registerAndLogin` (intercepts the confirmation mail) and `requestSignedUrl` (sends a URL signed for `localhost:9000` to `minio:9000` with the signed `Host`). SI-03.7 reuses them.
  - Browser CORS checked against MinIO on the host: preflight `OPTIONS` for `PUT` from another origin returns 204 with the origin allowed, and `Access-Control-Expose-Headers` includes `Etag`. This closes the SI-03.1 CORS note.

### SI-03.7 — Expor consulta, streaming e download
- **Status:** completed
- **Tests:** 24 passing (`test/videos-playback.e2e-spec.ts` 5 — all scenarios of `nestjs-project/specs/videos-playback.plan.md`; `videos.service.spec.ts` 19, of which 8 are new read-path tests)
- **Observations:**
  - Presigned playback URLs (stream, download, thumbnail) live for 1 hour (`PLAYBACK_URL_TTL_SECONDS = 3600`); TD-07 names no value. `expiresAt` in the response follows the same TTL.
  - Stream and download return the URL in JSON (no 302), per TD-07 Revisions; the download URL carries the RFC 6266 `Content-Disposition` from SI-03.2.
  - `prettier --write test` rewrote line endings of 4 unrelated test files; restored them with `git checkout`.

### SI-03.8 — Infra: Criar o container video-worker
- **Status:** completed
- **Tests:** 1 passing (`worker.module.spec.ts`); manual checks: container `video-worker` runs with no published port, logs `Video worker started`, `ffmpeg`/`ffprobe` 5.1.9 available
- **Observations:**
  - The TypeORM options factory moved to `src/database/typeorm-options.ts` so `AppModule` and `WorkerModule` share it (same values as before).
  - `WorkerModule` loads `Video`, `Channel` and `User` in `forFeature`: TypeORM needs the whole relation graph (`Channel.user`).
  - Dev worker runs `nest start --watch --entryFile worker --path tsconfig.worker.json` with its own `outDir` (`dist-worker`, git-ignored) so it never races the API's `dist`. First compile on the Windows bind mount takes about 2–3 minutes.
  - `init: true` + `stop_grace_period: 30s` on the service; `docker compose stop` ends it with 143 (SIGTERM). Shutdown with an active job is checked in SI-03.9, once the processor exists.

### SI-03.9 — Implementar o processamento do vídeo no worker
- **Status:** completed
- **Tests:** 19 new passing (`video.processor.spec.ts` 8, `video.processor.integration-spec.ts` 3, `ffmpeg.service.integration-spec.ts` 3, plus updated `env.validation` and `video-processing.producer` specs); `src/worker src/queue src/config` 35 passing. Manual end-to-end: a 3 s 640x360 MP4 enqueued for the real `video-worker` container became `ready` (3.080 s, 640x360, h264/aac, thumbnail stored).
- **Observations:**
  - Test isolation: new `QUEUE_PREFIX` setting (default `bull`, Joi-validated). A Jest setup file `src/test/queue-test-env.ts` forces `bull-test` (unit and e2e configs), so the running `video-worker` container never takes test jobs.
  - `Dockerfile.dev` now also installs `ffmpeg`, because the worker integration tests run in the `nestjs-api` container (as `nestjs-project/CLAUDE.md` requires). The test MP4 is generated with ffmpeg (`src/test/video-fixtures.ts`); no binary fixture in the repo.
  - Permanent failure = no video stream, or ffprobe/ffmpeg stderr matching invalid-media patterns (`Invalid data found`, `moov atom not found`, `could not find codec parameters`): video → `failed` with `failure_reason`, `UnrecoverableError` (1 attempt). Other errors are rethrown for BullMQ retry; `@OnWorkerEvent('failed')` marks the video `failed` after the last attempt. Updates are conditional on `status = processing`.
  - The worker signs the source URL with the internal client, TTL 2 h. Thumbnail at min(10% of duration, 5 s), scaled to ≤ 1280 px wide.
  - Not observed: stopping the container while a job is active (jobs finish in about 1 s, too fast to catch). `enableShutdownHooks` + `WorkerHost` close the BullMQ worker on SIGTERM, which waits for the active job; `stop_grace_period: 30s` gives it time.

### SI-03.10 — Implementar limpeza de rascunhos abandonados
- **Status:** completed
- **Tests:** 4 passing (`video-cleanup.integration-spec.ts`); `src/worker` 19 passing
- **Observations:**
  - `VideoCleanupScheduler` (`OnApplicationBootstrap` in the worker) calls `upsertJobScheduler('video.cleanup-stale-drafts', { every: 3600000 })`; upsert keeps one scheduler across restarts. The real `video-worker` container registered it in Redis (`bull:video-processing:repeat`).
  - `VideoProcessor.cleanupStaleDrafts()` deletes `draft` rows older than 24 h (conditional on `status = draft`) after aborting the multipart upload; `NoSuchUpload` is ignored.
  - Added `@OnWorkerEvent('error')` logging: without a listener BullMQ printed "Unhandled error" when a test obliterated the queue while the first scheduled cleanup job was running.
  - Dev note: `nest start --watch` in the `video-worker` container does not see file changes made on the Windows host (bind mount has no inotify events), so the container keeps old code until `docker compose restart video-worker`. Document in SI-03.11 (follow-up: polling watch).

### SI-03.11 — Atualizar OpenAPI e documentação da fase
- **Status:** completed
- **Tests:** none new (docs + generated contract)
- **Observations:**
  - `openapi.json` exported with the 7 `/videos` endpoints; synced to `next-frontend/openapi.json` (gitignored there) and `lib/api/types.gen.ts` regenerated (openapi-typescript 7.13.0, one-off container; `package-lock.json` change from `npm install` reverted).
  - `nestjs-project/CLAUDE.md`: minio/redis/video-worker services, readiness checks, two S3 clients, worker watch caveat, worker tests and `QUEUE_PREFIX`. Root `CLAUDE.md` and `software-arch.mermaid`: queue is BullMQ + Redis.

## Final verification
- Unit + integration: 37 suites, 214 tests passing (`--runInBand`).
- E2E: 5 suites, 64 tests passing. Fixed the e2e setup file path (`<rootDir>` is `test/`).
- `npx tsc --noEmit`: OK.
- `npm run lint`: 148 errors, all in files that predate phase 03 (auth/channels/filters/mail/users specs, `create-test-data-source.ts`). Already red on `dev`. Follow-up.
- A first full run had a one-off deadlock in `migrations.integration-spec.ts` after the auth integration spec timed out (5 s `beforeAll`); it left the schema partial. Schema reset; the rerun was fully green. Possible flake to watch.
- Follow-ups: `.env.example` `MAIL_FROM` breaks Compose; polling watch for `video-worker` on Windows hosts; lint debt.
