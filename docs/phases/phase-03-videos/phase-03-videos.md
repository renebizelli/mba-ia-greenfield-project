---
kind: phase
name: phase-03-videos
test_specs_aware: true
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-19T15:57:58.669133900-03:00"
  docs/project-plan.md: "2026-12-19T15:36:31.279496800-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-19T15:57:58.419508200-03:00"
  docs/decisions/technical-decisions-openapi-docs-nestjs.md: "2026-12-19T15:36:31.261593400-03:00"
  docs/decisions/technical-decisions-next-frontend-openapi-typing.md: "2026-12-19T15:36:31.260610000-03:00"
  docs/decisions/technical-decisions-next-frontend-config-base.md: "2026-12-19T15:36:31.259612800-03:00"
  docs/decisions/technical-decisions-next-frontend-msw-foundation.md: "2026-12-19T15:36:31.260610000-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver upload de vídeos de até 10GB direto para o storage S3 compatível (MinIO), pré-cadastro automático do vídeo como rascunho, processamento automático em segundo plano por fila e worker (extração de duração e metadados, geração de thumbnail), URL única por vídeo, reprodução via streaming (Range/206) e download.

---

## Step Implementations

### SI-03.1 — Infra: Configurar storage e fila no ambiente

**Description:** Sobe o MinIO e o Redis no Docker Compose e cria a configuração tipada de storage e fila, base para todos os SIs seguintes.

**Technical actions:**

1. Editar `nestjs-project/compose.yaml` — adicionar os serviços `minio` (portas 9000/9001, volume persistente, healthcheck), `createbuckets` (imagem `minio/mc`: cria o bucket privado e aplica CORS com `ExposeHeaders: ETag` para o upload multipart) e `redis` (AOF ligado, healthcheck); `nestjs-api` passa a depender de `minio` e `redis` (per `phase-03-videos/TD-09`, `phase-03-videos/TD-01`)
2. Criar `src/config/storage.config.ts` — `registerAs('storage', ...)` com `endpoint` (`STORAGE_ENDPOINT`, interno `http://minio:9000`), `publicEndpoint` (`STORAGE_PUBLIC_ENDPOINT`), `region`, `accessKey`, `secretKey`, `bucket`, `forcePathStyle` (per `phase-03-videos/TD-09`; inherited `phase-01-configuracao-base/TD-03`)
3. Criar `src/config/queue.config.ts` — `registerAs('queue', ...)` com `REDIS_HOST` (`redis`), `REDIS_PORT` (per `phase-03-videos/TD-01`)
4. Editar `src/config/env.validation.ts` — adicionar as chaves `STORAGE_*` e `REDIS_*` ao schema Joi (inherited `phase-01-configuracao-base/TD-02`)
5. Editar `.env.example` e `.env` — adicionar as chaves novas com os nomes de serviço do Compose como host (nunca `localhost` nos hosts internos)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| Joi env schema (chaves `STORAGE_*`, `REDIS_*`) | Integration: valores ausentes/inválidos rejeitados | `src/config/env.validation.integration-spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- `docker compose up -d` deixa `minio`, `redis`, `db` e `nestjs-api` com status running/healthy
- O bucket configurado em `STORAGE_BUCKET` existe depois do `createbuckets` e não aceita leitura anônima
- A aplicação não inicia quando `STORAGE_ENDPOINT` ou `REDIS_HOST` está ausente, com erro de validação do Joi

---

### SI-03.2 — Implementar StorageService (S3 compatível)

**Description:** Encapsula todo o acesso ao MinIO/S3 num serviço único, com dois clientes S3 (interno e público), para que nenhum outro módulo use o SDK direto.

**Technical actions:**

1. Instalar `@aws-sdk/client-s3` e `@aws-sdk/s3-request-presigner` no container (`docker compose exec nestjs-api npm install ...`); consultar a doc da versão via context7 antes de usar (per `phase-03-videos/TD-02`)
2. Criar `src/storage/storage.service.ts` — dois `S3Client`: `internal` (`STORAGE_ENDPOINT`) para operações do servidor e do worker, `public` (`STORAGE_PUBLIC_ENDPOINT`) só para assinar URLs entregues ao navegador; ambos com `forcePathStyle: true` (per `phase-03-videos/TD-09`; validation AMB-2)
3. Implementar em `StorageService`: `createMultipartUpload(key, mimeType)`, `presignUploadParts(key, uploadId, partNumbers)` (cliente público), `completeMultipartUpload(key, uploadId, parts)`, `abortMultipartUpload(key, uploadId)`, `headObject(key)`, `putObject(key, body, contentType)`, `deleteObject(key)` (per `phase-03-videos/TD-02`, `phase-03-videos/TD-03`)
4. Implementar `presignGet(key, { client: 'public' | 'internal', ttlSeconds, downloadFilename? })` — `downloadFilename` gera `ResponseContentDisposition=attachment; filename="..."` (per `phase-03-videos/TD-07`, `phase-03-videos/TD-05`)
5. Criar `src/storage/storage.module.ts` — exporta `StorageService`; injeta `storageConfig.KEY` via `ConfigType` (inherited `phase-01-configuracao-base/TD-01`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `StorageService` | Integration: real MinIO (multipart create/complete/abort, head, presign GET com Range) | `src/storage/storage.service.integration-spec.ts` |
| `StorageModule` | Unit: compilation test | `src/storage/storage.module.spec.ts` |

**Dependencies:** SI-03.1 — precisa do MinIO no Compose e do `storageConfig`

**Acceptance criteria:**

- Um upload multipart de 2 partes criado e completado pelo serviço gera um objeto com o tamanho igual à soma das partes
- `abortMultipartUpload` faz `ListParts` do mesmo `uploadId` falhar com `NoSuchUpload`
- Uma URL de `presignGet` com o cliente público usa o host de `STORAGE_PUBLIC_ENDPOINT`; com o cliente interno usa o host de `STORAGE_ENDPOINT`
- Um GET na URL pré-assinada com `Range: bytes=0-99` retorna `206` com 100 bytes
- Uma URL com `downloadFilename` retorna o header `Content-Disposition: attachment; filename="..."`

---

### SI-03.3 — Criar entidade Video e migration

**Description:** Cria a tabela `videos` com o ciclo de status e o id curto único, ligada ao canal do usuário.

**Technical actions:**

1. Criar `src/videos/entities/video.entity.ts` — campos, tipos e constraints de `### Data Model → Video` (enum `video_status`: `draft`, `processing`, `ready`, `failed`, default `draft`) (per `phase-03-videos/TD-08`)
2. Adicionar a relação `Channel` 1:N `Video` em `src/channels/entities/channel.entity.ts` (`@OneToMany`) e `@ManyToOne` em `Video` com `channel_id`, on delete cascade
3. Criar `src/videos/short-id.util.ts` — `generateShortId()` com `crypto.randomBytes(8)` em base64url, 11 caracteres (per `phase-03-videos/TD-06`)
4. Gerar a migration `CreateVideos` (`npm run migration:generate`) — tabela, enum, unique em `short_id`, índice em `channel_id` e em (`status`, `created_at`); revisar o SQL gerado
5. Registrar `Video` na lista de entidades do `TypeOrmModule` e do `data-source.ts` (inherited conventions de phase 01)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `Video` entity | Integration: unique `short_id`, default `draft`, cascade ao apagar canal, FK obrigatória | `src/videos/entities/video.entity.integration-spec.ts` |
| `generateShortId` | Unit: tamanho 11, alfabeto `[A-Za-z0-9_-]` | `src/videos/short-id.util.spec.ts` |

**Dependencies:** none

**Acceptance criteria:**

- `npm run migration:run` cria a tabela `videos`; `migration:revert` a remove sem erro
- Inserir dois vídeos com o mesmo `short_id` viola a constraint unique
- Um vídeo inserido sem `status` fica com `draft`
- Apagar o canal apaga os vídeos dele

---

### SI-03.4 — Infra: Configurar fila de processamento (BullMQ)

**Description:** Liga a aplicação ao Redis pela integração oficial do NestJS e define a fila `video-processing` com a política de retry do job.

**Technical actions:**

1. Instalar `@nestjs/bullmq` e `bullmq` no container; consultar a doc da versão via context7 (página oficial de filas do NestJS) (per `phase-03-videos/TD-01`)
2. Criar `src/queue/queue.module.ts` — `BullModule.forRootAsync` com `queueConfig.KEY` e `BullModule.registerQueue({ name: 'video-processing' })`; exporta o `BullModule` (per `phase-03-videos/TD-01`)
3. Criar `src/queue/video-processing.producer.ts` — `enqueueProcess(videoId)`: `queue.add('video.process', { videoId }, { jobId: videoId, attempts: 3, backoff: { type: 'exponential', delay: 30000 }, removeOnComplete: true })` (per `### Events/Messages → video.process`; `phase-03-videos/TD-08`)
4. Criar `src/queue/queue.constants.ts` — nomes da fila e dos jobs (`video-processing`, `video.process`, `video.cleanup-stale-drafts`), compartilhados por API e worker

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `QueueModule` | Unit: compilation test | `src/queue/queue.module.spec.ts` |
| `VideoProcessingProducer` | Integration: real Redis — job criado com `jobId = videoId`; segundo `enqueue` do mesmo id não duplica | `src/queue/video-processing.producer.integration-spec.ts` |

**Dependencies:** SI-03.1 — precisa do Redis no Compose e do `queueConfig`

**Acceptance criteria:**

- `enqueueProcess(id)` cria na fila `video-processing` um job `video.process` com payload `{ "videoId": id }` e `attempts: 3`
- Chamar `enqueueProcess` duas vezes com o mesmo id deixa um único job na fila
- A aplicação inicia conectada ao Redis do serviço `redis`

---

### SI-03.5 — Implementar fluxo de upload no VideosService

**Description:** Implementa as regras do upload direto: pré-cadastro do rascunho, URLs das partes, conclusão com verificação de tamanho e enfileiramento, e cancelamento.

**Technical actions:**

1. Criar `src/videos/videos.service.ts` — `createDraft(userId, dto)`: busca o canal do usuário, cria `Video` (`short_id` via `generateShortId` com retry em violação unique, `storage_key = videos/{id}/original`), chama `createMultipartUpload`, salva `upload_id`, retorna `partSize = 67108864` e `partCount = ceil(sizeBytes / partSize)` (per `phase-03-videos/TD-03`, `phase-03-videos/TD-06`, `phase-03-videos/TD-10`)
2. `presignParts(userId, shortId, partNumbers)`: verifica dono (`VIDEO_NOT_FOUND`), status `draft` com `upload_id` (`VIDEO_NOT_UPLOADABLE`), `partNumbers` dentro de `partCount`; delega a `StorageService.presignUploadParts` (per `phase-03-videos/TD-02`)
3. `completeUpload(userId, shortId, parts)`: `completeMultipartUpload` (erro do storage → `UPLOAD_INCOMPLETE`), `headObject`; tamanho diferente de `size_bytes` → apaga o objeto, status `failed`, `UPLOAD_SIZE_MISMATCH`; senão limpa `upload_id`, status `processing` e `enqueueProcess(video.id)` (per `phase-03-videos/TD-03`, `phase-03-videos/TD-10`, `### Events/Messages → video.process`)
4. `abortUpload(userId, shortId)`: só em `draft`; `abortMultipartUpload` e apaga a linha do vídeo
5. Criar em `src/common/exceptions/domain.exception.ts` as exceções `VideoNotFoundException` (404 `VIDEO_NOT_FOUND`), `VideoNotUploadableException` (409 `VIDEO_NOT_UPLOADABLE`), `UploadIncompleteException` (422 `UPLOAD_INCOMPLETE`), `UploadSizeMismatchException` (422 `UPLOAD_SIZE_MISMATCH`), `VideoNotReadyException` (409 `VIDEO_NOT_READY`) (per `### Error Catalog`; inherited `phase-02-auth/TD-07`)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` (upload) | Unit: branches de dono, status, tamanho divergente, retry do `short_id` (mock repo, storage e producer) | `src/videos/videos.service.spec.ts` |
| `VideosService` (upload) | Integration: DB real + MinIO real — rascunho criado, complete muda para `processing` | `src/videos/videos.service.integration-spec.ts` |

**Dependencies:** SI-03.2 (StorageService), SI-03.3 (entidade Video), SI-03.4 (producer da fila)

**Acceptance criteria:**

- `createDraft` persiste um vídeo `draft` com `upload_id` preenchido e `short_id` de 11 caracteres
- `completeUpload` com o objeto do tamanho declarado deixa o vídeo `processing`, `upload_id` nulo, e cria o job `video.process`
- `completeUpload` com o objeto de tamanho diferente deixa o vídeo `failed`, apaga o objeto e lança `UPLOAD_SIZE_MISMATCH`
- Qualquer operação de upload de um usuário que não é o dono lança `VIDEO_NOT_FOUND`
- `abortUpload` num vídeo `draft` apaga a linha e aborta o multipart; num vídeo `processing` lança `VIDEO_NOT_UPLOADABLE`

---

### SI-03.6 — Expor endpoints de upload

**Route:** POST /videos, POST /videos/:shortId/upload/parts, POST /videos/:shortId/upload/complete, DELETE /videos/:shortId/upload
**Test Specs:** see `nestjs-project/specs/videos-upload.plan.md`
**Authorization:** Authenticated (criação); Owner (demais rotas) — per `### Authorization Matrix`

**Description:** Expõe o handshake de upload como API REST protegida por JWT, com DTOs validados e documentação OpenAPI.

**Technical actions:**

1. Criar `src/videos/dto/create-video.dto.ts`, `presign-parts.dto.ts`, `complete-upload.dto.ts` — campos e regras de `### API Contracts → Validation Rules — videos` com `class-validator` (inherited `phase-02-auth/TD-06`)
2. Criar `src/videos/videos.controller.ts` — as 4 rotas, request/response conforme `### API Contracts` (POST /videos → 201; parts → 200; complete → 200; DELETE → 204); usuário vindo do JWT (global `JwtAuthGuard`, inherited `phase-02-auth/TD-02`)
3. Adicionar decorators `@nestjs/swagger` nas rotas e DTOs (respostas e erros do Error Catalog) (inherited `openapi-docs-nestjs/TD-01`)
4. Criar `src/videos/videos.module.ts` — importa `TypeOrmModule.forFeature([Video, Channel])`, `StorageModule`, `QueueModule`; registrar `VideosModule` no `AppModule`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosModule` | Unit: compilation test | `src/videos/videos.module.spec.ts` |

**Dependencies:** SI-03.5 — o controller delega ao `VideosService`

**Acceptance criteria:**

- `POST /videos` com `{ filename, mimeType: "video/mp4", sizeBytes: 1048576 }` e token válido retorna `201` com `shortId`, `status: "draft"` e `upload.partSize: 67108864`
- `POST /videos` com `sizeBytes: 10737418241` retorna `400` (erro de validação)
- `POST /videos` com `mimeType: "video/x-msvideo"` retorna `400` (erro de validação)
- `POST /videos` sem token retorna `401`
- `POST /videos/:shortId/upload/parts` de outro usuário retorna `404` com `errorCode: "VIDEO_NOT_FOUND"`
- `POST /videos/:shortId/upload/complete` com as partes enviadas às URLs pré-assinadas retorna `200` com `status: "processing"`
- `DELETE /videos/:shortId/upload` num vídeo `draft` retorna `204`

---

### SI-03.7 — Expor consulta, streaming e download

**Route:** GET /videos/:shortId, GET /videos/:shortId/stream, GET /videos/:shortId/download
**Test Specs:** see `nestjs-project/specs/videos-playback.plan.md`
**Authorization:** Owner — per `### Authorization Matrix` (stream e download só com status `ready`)

**Description:** Permite ao dono acompanhar o status do vídeo e obter URLs pré-assinadas para tocar (Range/206 no storage) e baixar.

**Technical actions:**

1. Adicionar em `VideosService`: `findOwned(userId, shortId)` (404 `VIDEO_NOT_FOUND` para não dono ou id inválido), `getStreamUrl` e `getDownloadUrl` (status diferente de `ready` → `VIDEO_NOT_READY`) usando `presignGet` com o cliente público (per `phase-03-videos/TD-07`; validation AMB-1, AMB-2)
2. `getDownloadUrl` passa `downloadFilename = original_filename` (per `phase-03-videos/TD-07`)
3. `toResponse(video)` — monta o corpo de `GET /videos/:shortId` com `thumbnailUrl` pré-assinada quando `thumbnail_key` existe (per `phase-03-videos/TD-09`)
4. Adicionar as 3 rotas `GET` em `VideosController` com DTOs de resposta e decorators Swagger; as URLs voltam em JSON (`url`, `expiresAt`), sem redirect 302 (per `phase-03-videos/TD-07` Revisions)

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideosService` (leitura) | Unit: branches de dono, status `ready`/não `ready`, thumbnail nula | `src/videos/videos.service.spec.ts` |

**Dependencies:** SI-03.6 — reusa controller e módulo

**Acceptance criteria:**

- `GET /videos/:shortId` do dono retorna `200` com `status` atual e `thumbnailUrl: null` antes do processamento
- `GET /videos/:shortId/stream` de um vídeo `ready` retorna `200` com `url`; um GET nessa URL com `Range: bytes=0-1023` retorna `206`
- `GET /videos/:shortId/download` de um vídeo `ready` retorna `200` com `url`; a URL responde com `Content-Disposition: attachment`
- `GET /videos/:shortId/stream` de um vídeo `processing` retorna `409` com `errorCode: "VIDEO_NOT_READY"`
- `GET /videos/:shortId` de outro usuário retorna `404` com `errorCode: "VIDEO_NOT_FOUND"`
- Nenhuma das rotas responde com `302`

---

### SI-03.8 — Infra: Criar o container video-worker

**Description:** Cria o entrypoint do worker no mesmo código do `nestjs-project` e o container separado com FFmpeg, sem servidor HTTP.

**Technical actions:**

1. Criar `src/worker.ts` — `NestFactory.createApplicationContext(WorkerModule)` (sem HTTP), com `enableShutdownHooks()` (per `phase-03-videos/TD-04`)
2. Criar `src/worker/worker.module.ts` — importa só `ConfigModule`, `TypeOrmModule` (`Video`, `Channel`), `StorageModule` e `QueueModule`; nenhum módulo HTTP (per `phase-03-videos/TD-04`)
3. Criar `nestjs-project/Dockerfile.worker.dev` — mesma base do `Dockerfile.dev` com `ffmpeg` (inclui `ffprobe`) instalado (per `phase-03-videos/TD-04`, `phase-03-videos/TD-05`)
4. Editar `compose.yaml` — serviço `video-worker` com o mesmo volume do código, comando de start do worker em watch, `depends_on` de `db`, `minio`, `redis`; adicionar o script `start:worker` (e `start:worker:dev`) no `package.json`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `WorkerModule` | Unit: compilation test | `src/worker/worker.module.spec.ts` |

**Dependencies:** SI-03.2 (StorageModule), SI-03.3 (entidade), SI-03.4 (QueueModule)

**Acceptance criteria:**

- `docker compose up -d` deixa o serviço `video-worker` running, sem porta HTTP exposta
- `docker compose exec video-worker ffprobe -version` e `ffmpeg -version` retornam a versão sem erro
- Parar o container encerra o worker sem job preso em `active` (shutdown hooks)

---

### SI-03.9 — Implementar o processamento do vídeo no worker

**Description:** Consome o job `video.process`: extrai duração e metadados com ffprobe, gera a thumbnail com ffmpeg e aplica a política de falha.

**Technical actions:**

1. Criar `src/worker/ffmpeg.service.ts` — `probe(url)` e `extractFrame(url, atSeconds)` via `child_process.spawn` (sem `fluent-ffmpeg`); `probe` faz parse do JSON de `ffprobe -print_format json -show_format -show_streams`; saída de erro e código de saída viram exceção tipada (per `phase-03-videos/TD-05`)
2. Criar `src/worker/video.processor.ts` — `@Processor('video-processing')` + `WorkerHost`; job `video.process`: carrega o vídeo, sai sem efeito se status ≠ `processing` (idempotência), assina GET com o cliente **interno** (per `### Events/Messages → video.process`; validation AMB-2)
3. Gravar `duration_seconds`, `width`, `height`, `video_codec`, `audio_codec`; gerar o frame em 10% da duração (máx. 5 s), `putObject` em `thumbnails/{id}.jpg`, salvar `thumbnail_key` e status `ready` (per `phase-03-videos/TD-05`)
4. Política de falha: sem stream de vídeo ou container inválido → `UnrecoverableError` (sem retry), status `failed` com `failure_reason`; erro transitório → relança para o retry do BullMQ; no evento `failed` da última tentativa → status `failed` (per `phase-03-videos/TD-08`)
5. Registrar `VideoProcessor` e `FfmpegService` no `WorkerModule`

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `FfmpegService` | Integration: binários reais com um MP4 curto de fixture servido pelo MinIO (probe e frame) | `src/worker/ffmpeg.service.integration-spec.ts` |
| `VideoProcessor` | Unit: branches status ≠ `processing`, erro permanente, erro transitório, última tentativa (mock repo, storage, ffmpeg) | `src/worker/video.processor.spec.ts` |
| `VideoProcessor` | Integration: DB + MinIO + Redis reais — vídeo `processing` termina `ready` com thumbnail | `src/worker/video.processor.integration-spec.ts` |

**Dependencies:** SI-03.5 (o job é criado no complete), SI-03.8 (worker e FFmpeg)

**Acceptance criteria:**

- Depois do `complete` de um MP4 válido, o vídeo passa a `ready` com `duration_seconds`, `width`, `height` preenchidos e `thumbnail_key = thumbnails/{id}.jpg`
- O objeto `thumbnails/{id}.jpg` existe no bucket e é um JPEG
- Um arquivo enviado como `video/mp4` que não é vídeo termina `failed` com `failure_reason` preenchido, sem novas tentativas
- Um job de um vídeo que já está `ready` termina sem mudar o vídeo
- Uma falha transitória nas 3 tentativas deixa o vídeo `failed`

---

### SI-03.10 — Implementar limpeza de rascunhos abandonados

**Description:** Remove uploads que nunca chegaram ao "complete", para não deixar partes órfãs no storage nem rascunhos eternos.

**Technical actions:**

1. No bootstrap do worker, registrar o scheduler com `queue.upsertJobScheduler('video.cleanup-stale-drafts', { every: 3600000 })` (per `### Events/Messages → video.cleanup-stale-drafts`; `phase-03-videos/TD-01`)
2. No `VideoProcessor`, tratar o job `video.cleanup-stale-drafts`: buscar vídeos `draft` com `created_at` mais antigo que 24 h (índice `status, created_at`) (per `phase-03-videos/TD-08`)
3. Para cada vídeo: `abortMultipartUpload` (ignorar `NoSuchUpload`) e apagar a linha

**Tests:**

| Artifact | Layer | Test file |
|----------|-------|-----------|
| `VideoProcessor` (cleanup) | Integration: DB + MinIO reais — rascunho de 25 h removido, rascunho de 1 h mantido, vídeo `processing` antigo mantido | `src/worker/video-cleanup.integration-spec.ts` |

**Dependencies:** SI-03.9 — reusa `VideoProcessor` e `WorkerModule`

**Acceptance criteria:**

- O job de limpeza remove um vídeo `draft` criado há mais de 24 h e aborta o multipart dele
- O job mantém vídeos `draft` com menos de 24 h e vídeos em qualquer outro status
- Rodar o job duas vezes seguidas não gera erro
- Depois do start do worker existe um job scheduler `video.cleanup-stale-drafts` no Redis

---

### SI-03.11 — Atualizar OpenAPI e documentação da fase

**Description:** Mantém o contrato OpenAPI exportado e a documentação do projeto em dia com os serviços novos (MinIO, Redis, worker).

**Technical actions:**

1. Rodar `npm run openapi:export` e commitar `nestjs-project/openapi.json` com os endpoints de vídeo (inherited `openapi-docs-nestjs/TD-02`)
2. Rodar o script de sync do contrato para `next-frontend/openapi.json` e o codegen de tipos (inherited `next-frontend-openapi-typing/TD-02`, `next-frontend-openapi-typing/TD-03`)
3. Editar `nestjs-project/CLAUDE.md` — serviços `minio`, `redis`, `video-worker`, verificação de prontidão (`mc ready`, `redis-cli ping`), comando do worker
4. Editar `CLAUDE.md` da raiz — Message Queue decidida (BullMQ + Redis) e o container do worker; atualizar `docs/diagrams/software-arch.mermaid` (fila deixa de ser TBD)

**Tests:** _(empty — documentation and generated contract; checked by the openapi export integration test already in the suite)_

**Dependencies:** SI-03.7 (todas as rotas existem), SI-03.10 (worker completo)

**Acceptance criteria:**

- `nestjs-project/openapi.json` contém os 7 endpoints de `/videos` com os códigos de erro do Error Catalog
- `next-frontend/openapi.json` é idêntico ao do backend depois do sync
- O `CLAUDE.md` da raiz não marca mais a Message Queue como TBD

---

## Technical Specifications

### Data Model

#### Video

| Field | Type | Constraints |
|-------|------|-------------|
| id | uuid | PK, generated |
| short_id | varchar(11) | unique, not null — random base64url id (per `phase-03-videos/TD-06`) |
| channel_id | uuid | FK → `channels.id`, not null, on delete cascade |
| status | enum `video_status` (`draft`, `processing`, `ready`, `failed`) | not null, default `draft` (per `phase-03-videos/TD-08`) |
| failure_reason | text | nullable — set only when `status = failed` |
| original_filename | varchar(255) | not null |
| mime_type | varchar(100) | not null — one of `video/mp4`, `video/webm`, `video/quicktime` (per `phase-03-videos/TD-10`) |
| size_bytes | bigint | not null — declared size, 1 ≤ size ≤ 10737418240 (per `phase-03-videos/TD-10`) |
| storage_key | varchar(255) | not null — object key of the original file (`videos/{id}/original`) |
| upload_id | varchar(255) | nullable — S3 multipart `uploadId`; cleared after complete/abort (per `phase-03-videos/TD-02`) |
| duration_seconds | numeric(10,3) | nullable — set by the worker from ffprobe (per `phase-03-videos/TD-05`) |
| width | integer | nullable — from ffprobe |
| height | integer | nullable — from ffprobe |
| video_codec | varchar(50) | nullable — from ffprobe |
| audio_codec | varchar(50) | nullable — from ffprobe |
| thumbnail_key | varchar(255) | nullable — object key of the generated thumbnail (`thumbnails/{id}.jpg`) |
| created_at | timestamptz | default now() |
| updated_at | timestamptz | default now(), updated on change |

**Relations:** `Channel` has many `Video` (one-to-many); `Video` belongs to `Channel`.
**Indexes:** unique on `short_id`; index on `channel_id`; index on (`status`, `created_at`) for the stale-draft cleanup.

### API Contracts

All endpoints require the JWT access token (global `JwtAuthGuard`, inherited `phase-02-auth/TD-02`). Error envelope `{ statusCode, error, message }` with domain codes (inherited `phase-02-auth/TD-07`). In the frontend, these endpoints are called only by BFF Route Handlers (inherited `next-frontend-config-base/TD-03`; `phase-03-videos/TD-07` Revisions). The browser talks to storage only through the presigned URLs returned here.

#### POST /videos (SI-03.5)

**Request headers:**
- Authorization: Bearer {accessToken}
- Content-Type: application/json

**Request body:**
- filename: string, required — 1..255 characters
- mimeType: string, required — one of `video/mp4`, `video/webm`, `video/quicktime`
- sizeBytes: integer, required — 1 ≤ value ≤ 10737418240

**Response 201:**
- id: string (uuid)
- shortId: string (11 chars)
- status: `draft`
- upload: object
  - uploadId: string
  - partSize: integer (bytes; 67108864 = 64 MiB)
  - partCount: integer (`ceil(sizeBytes / partSize)`)

**Error responses:**
- 400 validation error: when the body fails schema validation (size above 10 GiB, MIME type outside the allowlist, missing fields)
- 401 UNAUTHORIZED: when the access token is missing or invalid

---

#### POST /videos/:shortId/upload/parts (SI-03.5)

**Request headers:**
- Authorization: Bearer {accessToken}
- Content-Type: application/json

**Request body:**
- partNumbers: integer[], required — 1..100 items, each 1 ≤ n ≤ `partCount`

**Response 200:**
- parts: array of `{ partNumber: integer, url: string }` — presigned `UploadPart` URLs signed with `STORAGE_PUBLIC_ENDPOINT`, short TTL (per `phase-03-videos/TD-02`, `phase-03-videos/TD-09`)

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video with `shortId` exists or the caller is not the owner
- 409 VIDEO_NOT_UPLOADABLE: when the video status is not `draft` or it has no open `uploadId`
- 400 validation error: when `partNumbers` is empty, too long, or out of range

---

#### POST /videos/:shortId/upload/complete (SI-03.5)

**Request headers:**
- Authorization: Bearer {accessToken}
- Content-Type: application/json

**Request body:**
- parts: array, required — `{ partNumber: integer, etag: string }`, 1..`partCount` items, sorted by `partNumber`

**Response 200:**
- id: string (uuid)
- shortId: string
- status: `processing`

Effect: `CompleteMultipartUpload`, then `HeadObject`; when the real size equals `sizeBytes`, status → `processing` and the `video.process` job is enqueued (per `phase-03-videos/TD-03`, `phase-03-videos/TD-10`).

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video with `shortId` exists or the caller is not the owner
- 409 VIDEO_NOT_UPLOADABLE: when the video status is not `draft`
- 422 UPLOAD_INCOMPLETE: when storage rejects the part list (missing part, wrong ETag)
- 422 UPLOAD_SIZE_MISMATCH: when the stored object size differs from `sizeBytes` (the object is deleted and status → `failed`)
- 400 validation error: when `parts` is empty or malformed

---

#### DELETE /videos/:shortId/upload (SI-03.5)

**Request headers:**
- Authorization: Bearer {accessToken}

**Response 204:** No content. Effect: `AbortMultipartUpload` and delete of the draft video.

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video with `shortId` exists or the caller is not the owner
- 409 VIDEO_NOT_UPLOADABLE: when the video status is not `draft`

---

#### GET /videos/:shortId (SI-03.7)

**Request headers:**
- Authorization: Bearer {accessToken}

**Response 200:**
- id: string (uuid)
- shortId: string
- status: `draft` | `processing` | `ready` | `failed`
- failureReason: string | null
- originalFilename: string
- mimeType: string
- sizeBytes: integer
- durationSeconds: number | null
- width: integer | null
- height: integer | null
- thumbnailUrl: string | null — presigned GET URL (public endpoint) when `thumbnail_key` is set
- createdAt: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video with `shortId` exists or the caller is not the owner

---

#### GET /videos/:shortId/stream (SI-03.7)

**Request headers:**
- Authorization: Bearer {accessToken}

**Response 200:**
- url: string — presigned GET URL for the original object, signed with `STORAGE_PUBLIC_ENDPOINT`; storage serves `Range` / `206 Partial Content` (per `phase-03-videos/TD-07`)
- expiresAt: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video with `shortId` exists or the caller is not the owner (Phase 03 access rule: owner only — validation AMB-1)
- 409 VIDEO_NOT_READY: when the video status is not `ready`

---

#### GET /videos/:shortId/download (SI-03.7)

**Request headers:**
- Authorization: Bearer {accessToken}

**Response 200:**
- url: string — presigned GET URL with `ResponseContentDisposition=attachment; filename="{originalFilename}"` (per `phase-03-videos/TD-07`)
- expiresAt: string (ISO-8601)

**Error responses:**
- 404 VIDEO_NOT_FOUND: when no video with `shortId` exists or the caller is not the owner
- 409 VIDEO_NOT_READY: when the video status is not `ready`

---

#### Validation Rules — videos

- `filename`: required, string, 1..255 characters
- `mimeType`: required, one of `video/mp4`, `video/webm`, `video/quicktime`
- `sizeBytes`: required, integer, 1..10737418240
- `partNumbers`: required, array of 1..100 integers, each in 1..`partCount`
- `parts[].partNumber`: required, integer ≥ 1; `parts[].etag`: required, non-empty string
- `shortId` path param: 11 characters, `[A-Za-z0-9_-]`; any other value → 404 VIDEO_NOT_FOUND

### Authorization Matrix

| Endpoint | Anonymous | Authenticated | Owner |
|----------|-----------|---------------|-------|
| POST /videos | ✗ | ✓ (creates a video in the caller's channel) | ✓ |
| POST /videos/:shortId/upload/parts | ✗ | ✗ (404) | ✓ |
| POST /videos/:shortId/upload/complete | ✗ | ✗ (404) | ✓ |
| DELETE /videos/:shortId/upload | ✗ | ✗ (404) | ✓ |
| GET /videos/:shortId | ✗ | ✗ (404) | ✓ |
| GET /videos/:shortId/stream | ✗ | ✗ (404) | ✓ (status `ready` only) |
| GET /videos/:shortId/download | ✗ | ✗ (404) | ✓ (status `ready` only) |

Owner = the user whose channel owns the video. Non-owners receive 404 (not 403) so the existence of a draft is not exposed. Public and anonymous access starts in Phase 04 with visibility (validation AMB-1).

### Error Catalog

| errorCode | HTTP | Trigger |
|-----------|------|---------|
| VIDEO_NOT_FOUND | 404 | `shortId` does not exist, or the caller is not the owner |
| VIDEO_NOT_UPLOADABLE | 409 | Upload operation on a video that is not `draft` or has no open multipart upload |
| UPLOAD_INCOMPLETE | 422 | `CompleteMultipartUpload` rejected the part list (missing part or wrong ETag) |
| UPLOAD_SIZE_MISMATCH | 422 | `HeadObject` size differs from the declared `sizeBytes` (per `phase-03-videos/TD-10`) |
| VIDEO_NOT_READY | 409 | Stream or download requested while status is not `ready` |

Error shape inherited from `phase-02-auth/TD-07` (`DomainException` + `DomainExceptionFilter`).

### Events/Messages

#### video.process

**Payload:**

```json
{ "videoId": "uuid" }
```

**Producer:** `VideosService.completeUpload` in the API (per `phase-03-videos/TD-01`, `phase-03-videos/TD-03`)
**Consumer:** `VideoProcessor` in the `video-worker` container (per `phase-03-videos/TD-04`)
**Trigger:** the upload "complete" call succeeded and the video moved to `processing`.
**Delivery semantics:** at-least-once — BullMQ queue `video-processing`, `jobId = videoId` (deduplication), `attempts: 3`, exponential backoff; the processor is idempotent (it acts only when status is `processing`). Permanent errors (ffprobe finds no video stream / unsupported container) throw an unrecoverable error: no retry, status → `failed` with `failure_reason`. After the last failed attempt, status → `failed` (per `phase-03-videos/TD-08`).

**Processing steps (per `phase-03-videos/TD-05`):** the worker signs a short-lived GET URL with the **internal** endpoint (`STORAGE_ENDPOINT`, validation AMB-2); runs `ffprobe -print_format json -show_format -show_streams <url>` → duration, width, height, codecs; runs `ffmpeg -ss <t> -i <url> -frames:v 1` (t = 10% of duration, max 5 s) → JPEG; uploads the thumbnail to `thumbnails/{id}.jpg`; sets status → `ready`.

#### video.cleanup-stale-drafts (repeatable)

**Payload:**

```json
{}
```

**Producer:** BullMQ job scheduler (`upsertJobScheduler`) registered by the worker at startup (per `phase-03-videos/TD-01`)
**Consumer:** `VideoProcessor` in the `video-worker` container
**Trigger:** every hour; selects videos with `status = draft` and `created_at` older than 24 h.
**Delivery semantics:** at-least-once; idempotent — `AbortMultipartUpload` ignores already-aborted uploads; the video row is deleted (per `phase-03-videos/TD-08`).

---

## Dependency Map

```
SI-03.1 (root)
├── SI-03.2 — depends on SI-03.1 (MinIO + storageConfig)
├── SI-03.4 — depends on SI-03.1 (Redis + queueConfig)
SI-03.3 (root, independent)
SI-03.5 — depends on SI-03.2 + SI-03.3 + SI-03.4 (storage, entity, producer)
└── SI-03.6 — depends on SI-03.5 (controller delegates to service)
    └── SI-03.7 — depends on SI-03.6 (same controller/module)
SI-03.8 — depends on SI-03.2 + SI-03.3 + SI-03.4 (worker module imports)
SI-03.9 — depends on SI-03.5 + SI-03.8 (job produced at complete; worker + FFmpeg)
└── SI-03.10 — depends on SI-03.9 (same processor)
SI-03.11 — depends on SI-03.7 + SI-03.10 (all routes and worker done)
```

---

## Deliverables

- [ ] SI-03.1 — Infra: Configurar storage e fila no ambiente
- [ ] SI-03.2 — Implementar StorageService (S3 compatível)
- [ ] SI-03.3 — Criar entidade Video e migration
- [ ] SI-03.4 — Infra: Configurar fila de processamento (BullMQ)
- [ ] SI-03.5 — Implementar fluxo de upload no VideosService
- [ ] SI-03.6 — Expor endpoints de upload
- [ ] SI-03.7 — Expor consulta, streaming e download
- [ ] SI-03.8 — Infra: Criar o container video-worker
- [ ] SI-03.9 — Implementar o processamento do vídeo no worker
- [ ] SI-03.10 — Implementar limpeza de rascunhos abandonados
- [ ] SI-03.11 — Atualizar OpenAPI e documentação da fase

**Full test suites:**

- [ ] Backend tests pass (`docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E tests pass (`docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type/compilation checks pass (`docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Lint passes (`docker compose exec nestjs-api npm run lint`)
