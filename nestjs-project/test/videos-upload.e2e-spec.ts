import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { VIDEO_PROCESSING_QUEUE } from '../src/queue/queue.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import {
  registerAndLogin,
  requestSignedUrl,
} from './support/videos-e2e.helpers';

interface CreatedVideoBody {
  id: string;
  shortId: string;
  status: string;
  upload: { uploadId: string; partSize: number; partCount: number };
}

describe('Videos upload (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videos: Repository<Video>;
  let queue: Queue;
  let storage: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  let tokenA: string;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();
    dataSource = moduleFixture.get(DataSource);
    videos = dataSource.getRepository(Video);
    queue = moduleFixture.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    storage = moduleFixture.get(StorageService);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 30000);

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
    throttlerStorage.storage.clear();
    tokenA = await registerAndLogin(app, 'owner@example.com');
  });

  const createDraft = (token: string, sizeBytes = 1048576) =>
    request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({ filename: 'clip.mp4', mimeType: 'video/mp4', sizeBytes });

  describe('POST /videos', () => {
    it('creates-draft-with-multipart-upload', async () => {
      const res = await createDraft(tokenA).expect(201);
      const body = res.body as CreatedVideoBody;

      expect(body.shortId).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(body.status).toBe('draft');
      expect(body.upload.uploadId).toEqual(expect.any(String));
      expect(body.upload.uploadId.length).toBeGreaterThan(0);
      expect(body.upload.partSize).toBe(67108864);
      expect(body.upload.partCount).toBe(1);

      const row = await videos.findOne({
        where: { id: body.id },
        relations: { channel: true },
      });
      expect(row?.status).toBe(VideoStatus.DRAFT);
      expect(row?.channel.nickname).toBe('owner');
    });

    it('rejects-size-above-10-gib', async () => {
      await createDraft(tokenA, 10737418241).expect(400);
      expect(await videos.count()).toBe(0);
    });

    it('rejects-mime-type-outside-allowlist', async () => {
      await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${tokenA}`)
        .send({
          filename: 'clip.avi',
          mimeType: 'video/x-msvideo',
          sizeBytes: 1048576,
        })
        .expect(400);
    });

    it('requires-authentication', async () => {
      await request(app.getHttpServer())
        .post('/videos')
        .send({ filename: 'clip.mp4', mimeType: 'video/mp4', sizeBytes: 1 })
        .expect(401);
    });
  });

  describe('POST /videos/:shortId/upload/parts', () => {
    it('hides-video-from-non-owner', async () => {
      const { shortId } = (await createDraft(tokenA)).body as CreatedVideoBody;
      const tokenB = await registerAndLogin(app, 'other@example.com');

      const res = await request(app.getHttpServer())
        .post(`/videos/${shortId}/upload/parts`)
        .set('Authorization', `Bearer ${tokenB}`)
        .send({ partNumbers: [1] })
        .expect(404);

      expect((res.body as { error: string }).error).toBe('VIDEO_NOT_FOUND');
    });
  });

  describe('POST /videos/:shortId/upload/complete', () => {
    it('completes-upload-and-starts-processing', async () => {
      const content = Buffer.alloc(6 * 1024 * 1024, 5);
      const { id, shortId } = (await createDraft(tokenA, content.length))
        .body as CreatedVideoBody;

      const partsRes = await request(app.getHttpServer())
        .post(`/videos/${shortId}/upload/parts`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ partNumbers: [1] })
        .expect(200);
      const url = (partsRes.body as { parts: { url: string }[] }).parts[0].url;

      const put = await requestSignedUrl(url, { method: 'PUT', body: content });
      expect(put.status).toBe(200);
      const etag = put.headers.etag;

      const res = await request(app.getHttpServer())
        .post(`/videos/${shortId}/upload/complete`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ parts: [{ partNumber: 1, etag }] })
        .expect(200);

      expect((res.body as { status: string }).status).toBe('processing');
      const row = await videos.findOneByOrFail({ id });
      expect(row.status).toBe(VideoStatus.PROCESSING);
      expect(row.upload_id).toBeNull();
      expect(await queue.getJob(id)).toBeDefined();
      await storage.deleteObject(row.storage_key);
    });
  });

  describe('DELETE /videos/:shortId/upload', () => {
    it('cancels-draft-upload', async () => {
      const { id, shortId } = (await createDraft(tokenA))
        .body as CreatedVideoBody;

      await request(app.getHttpServer())
        .delete(`/videos/${shortId}/upload`)
        .set('Authorization', `Bearer ${tokenA}`)
        .expect(204);

      expect(await videos.countBy({ id })).toBe(0);
    });
  });
});
