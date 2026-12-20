import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Channel } from '../src/channels/entities/channel.entity';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { User } from '../src/users/entities/user.entity';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import { generateShortId } from '../src/videos/short-id.util';
import {
  registerAndLogin,
  requestSignedUrl,
} from './support/videos-e2e.helpers';

describe('Videos status, streaming and download (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let videos: Repository<Video>;
  let storage: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  let tokenA: string;
  let tokenB: string;
  let channelA: Channel;
  const storedKeys: string[] = [];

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
    storage = moduleFixture.get(StorageService);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  }, 30000);

  afterAll(async () => {
    await Promise.all(
      storedKeys.map((key) => storage.deleteObject(key).catch(() => {})),
    );
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    tokenA = await registerAndLogin(app, 'owner@example.com');
    tokenB = await registerAndLogin(app, 'other@example.com');
    const owner = await dataSource
      .getRepository(User)
      .findOneByOrFail({ email: 'owner@example.com' });
    channelA = await dataSource
      .getRepository(Channel)
      .findOneByOrFail({ user_id: owner.id });
  });

  async function seedVideo(
    status: VideoStatus,
    content?: Buffer,
  ): Promise<Video> {
    const shortId = generateShortId();
    const storageKey = `test/${shortId}/original`;
    if (content) {
      await storage.putObject(storageKey, content, 'video/mp4');
      storedKeys.push(storageKey);
    }
    return videos.save(
      videos.create({
        short_id: shortId,
        channel_id: channelA.id,
        status,
        original_filename: 'my clip.mp4',
        mime_type: 'video/mp4',
        size_bytes: content?.length ?? 4096,
        storage_key: storageKey,
      }),
    );
  }

  const get = (path: string, token: string) =>
    request(app.getHttpServer())
      .get(path)
      .set('Authorization', `Bearer ${token}`);

  describe('GET /videos/:shortId', () => {
    it('returns-status-for-owner', async () => {
      const video = await seedVideo(VideoStatus.PROCESSING);

      const res = await get(`/videos/${video.short_id}`, tokenA).expect(200);

      expect(res.body).toMatchObject({
        id: video.id,
        shortId: video.short_id,
        status: 'processing',
        thumbnailUrl: null,
      });
    });

    it('hides-video-from-non-owner', async () => {
      const video = await seedVideo(VideoStatus.PROCESSING);

      const res = await get(`/videos/${video.short_id}`, tokenB).expect(404);

      expect((res.body as { error: string }).error).toBe('VIDEO_NOT_FOUND');
    });
  });

  describe('GET /videos/:shortId/stream', () => {
    it('returns-presigned-url-with-range-support', async () => {
      const video = await seedVideo(VideoStatus.READY, Buffer.alloc(4096, 9));

      const res = await get(`/videos/${video.short_id}/stream`, tokenA).expect(
        200,
      );
      const body = res.body as { url: string; expiresAt: string };
      expect(body.url).toEqual(expect.any(String));
      expect(new Date(body.expiresAt).getTime()).toBeGreaterThan(Date.now());

      const media = await requestSignedUrl(body.url, {
        method: 'GET',
        range: 'bytes=0-1023',
      });
      expect(media.status).toBe(206);
      expect(media.body.length).toBe(1024);
    });

    it('rejects-video-not-ready', async () => {
      const video = await seedVideo(VideoStatus.PROCESSING);

      const res = await get(`/videos/${video.short_id}/stream`, tokenA).expect(
        409,
      );

      expect((res.body as { error: string }).error).toBe('VIDEO_NOT_READY');
    });
  });

  describe('GET /videos/:shortId/download', () => {
    it('returns-attachment-url', async () => {
      const video = await seedVideo(VideoStatus.READY, Buffer.alloc(4096, 9));

      const res = await get(
        `/videos/${video.short_id}/download`,
        tokenA,
      ).expect(200);
      const { url } = res.body as { url: string };

      const file = await requestSignedUrl(url, { method: 'GET' });
      expect(file.status).toBe(200);
      expect(file.headers['content-disposition']).toMatch(/^attachment/);
      expect(file.headers['content-disposition']).toContain('my clip.mp4');
    });
  });
});
