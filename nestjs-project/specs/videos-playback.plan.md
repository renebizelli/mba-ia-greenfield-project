---
subproject: backend
runner: jest+supertest
scope: phase-03-videos
si: SI-03.7
target_file: nestjs-project/test/videos-playback.e2e-spec.ts
---

# Video Status, Streaming and Download Endpoints Test Plan

## Application Overview

The owner of a video reads its status with `GET /videos/:shortId` and gets presigned storage URLs to play (`GET /videos/:shortId/stream`, served by storage with `Range` / `206 Partial Content`) and to download (`GET /videos/:shortId/download`, with `Content-Disposition: attachment`). URLs come back in JSON (no 302). Stream and download need status `ready`; non-owners get 404.

## Test Scenarios

### 1. GET /videos/:shortId

**Setup:** `beforeEach` truncate test DB; bootstrap the NestJS app with real MinIO from Compose; register + login users A (owner) and B; seed a video for A directly in the DB.

#### 1.1. returns-status-for-owner

**Covers AC:** #1
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. Seed a `processing` video for A with no `thumbnail_key`; GET /videos/:shortId with A's token
    - expect: status 200 with `status: "processing"` and `thumbnailUrl: null`

#### 1.2. hides-video-from-non-owner

**Covers AC:** #5
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. GET /videos/:shortId with B's token
    - expect: status 404 with `errorCode: "VIDEO_NOT_FOUND"`

### 2. GET /videos/:shortId/stream

**Setup:** same as group 1; seed a `ready` video for A and put a 4 KiB object at its `storage_key` in MinIO.

#### 2.1. returns-presigned-url-with-range-support

**Covers AC:** #2, #6
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. GET /videos/:shortId/stream with A's token
    - expect: status 200 (not 302) with `url` and `expiresAt`
  2. HTTP GET `url` with header `Range: bytes=0-1023`
    - expect: status 206 and 1024 bytes in the body

#### 2.2. rejects-video-not-ready

**Covers AC:** #4
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. Seed a `processing` video for A; GET /videos/:shortId/stream with A's token
    - expect: status 409 with `errorCode: "VIDEO_NOT_READY"`

### 3. GET /videos/:shortId/download

**Setup:** same as group 2.

#### 3.1. returns-attachment-url

**Covers AC:** #3, #6
**Source:** auto
**Last sync:** 2026-12-19T19:12:11Z

**Steps:**
  1. GET /videos/:shortId/download with A's token
    - expect: status 200 (not 302) with `url`
  2. HTTP GET `url`
    - expect: header `Content-Disposition` starts with `attachment` and contains the original filename
