---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.6
target_file: nestjs-project/test/videos-upload.e2e-spec.ts
---

# Video Upload Endpoints Test Plan

## Application Overview

The upload handshake lets an authenticated user send a video of up to 10 GB directly to S3-compatible storage (MinIO). `POST /videos` pre-registers the video as a `draft` and opens a multipart upload; `POST /videos/:shortId/upload/parts` returns presigned part URLs; `POST /videos/:shortId/upload/complete` closes the upload, checks the stored size and moves the video to `processing`; `DELETE /videos/:shortId/upload` cancels a draft. Only the owner can act on a video.

## Test Scenarios

### 1. POST /videos

**Setup:** `beforeEach` truncate test DB; bootstrap the NestJS app (`Test.createTestingModule({ imports: [AppModule] }).compile()`) with real MinIO and Redis from Compose; register + confirm + login a user to get an access token.

#### 1.1. creates-draft-with-multipart-upload

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. POST /videos with token and body `{ "filename": "clip.mp4", "mimeType": "video/mp4", "sizeBytes": 1048576 }`
    - expect: status 201
    - expect: body has `shortId` (11 chars, `[A-Za-z0-9_-]`), `status: "draft"`, `upload.uploadId` non-empty, `upload.partSize: 67108864`, `upload.partCount: 1`
    - expect: a `videos` row exists with `status = draft` and the caller's `channel_id`

#### 1.2. rejects-size-above-10-gib

**Covers AC:** #2
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. POST /videos with token and `sizeBytes: 10737418241`
    - expect: status 400 (validation error envelope)
    - expect: no `videos` row is created

#### 1.3. rejects-mime-type-outside-allowlist

**Covers AC:** #3
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. POST /videos with token and `mimeType: "video/x-msvideo"`
    - expect: status 400 (validation error envelope)

#### 1.4. requires-authentication

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. POST /videos without Authorization header and a valid body
    - expect: status 401

### 2. POST /videos/:shortId/upload/parts

**Setup:** same as group 1; user A creates a draft via POST /videos; user B is a second registered user.

#### 2.1. hides-video-from-non-owner

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. POST /videos/:shortId/upload/parts with user B's token and `{ "partNumbers": [1] }`
    - expect: status 404 with `errorCode: "VIDEO_NOT_FOUND"`

### 3. POST /videos/:shortId/upload/complete

**Setup:** same as group 1; user creates a draft for a 6 MiB buffer.

#### 3.1. completes-upload-and-starts-processing

**Covers AC:** #6
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. POST /videos/:shortId/upload/parts with `{ "partNumbers": [1] }`
    - expect: status 200 with `parts[0].url`
  2. HTTP PUT the buffer to `parts[0].url` and read the `ETag` response header
    - expect: status 200 from storage
  3. POST /videos/:shortId/upload/complete with `{ "parts": [{ "partNumber": 1, "etag": "<etag>" }] }`
    - expect: status 200 with `status: "processing"`
    - expect: the `videos` row has `status = processing` and `upload_id IS NULL`
    - expect: the `video-processing` queue has a job with id equal to the video id

### 4. DELETE /videos/:shortId/upload

**Setup:** same as group 1; user creates a draft via POST /videos.

#### 4.1. cancels-draft-upload

**Covers AC:** #7
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. DELETE /videos/:shortId/upload with the owner's token
    - expect: status 204
    - expect: the `videos` row no longer exists
