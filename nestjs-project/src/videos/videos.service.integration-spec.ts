import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { request } from 'http';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

/** PUT to a URL signed for the public host, sent to the MinIO service. */
function putSignedPart(url: string, body: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const signed = new URL(url);
    const internal = new URL(process.env.STORAGE_ENDPOINT as string);
    const req = request(
      {
        hostname: internal.hostname,
        port: internal.port,
        path: signed.pathname + signed.search,
        method: 'PUT',
        headers: { host: signed.host, 'content-length': body.length },
      },
      (res) => {
        res.resume();
        res.on('end', () =>
          res.statusCode === 200
            ? resolve(res.headers.etag as string)
            : reject(new Error(`PUT part returned ${res.statusCode}`)),
        );
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('VideosService upload flow (integration)', () => {
  let module: TestingModule;
  let service: VideosService;
  let storage: StorageService;
  let dataSource: DataSource;
  let videos: Repository<Video>;
  let queue: Queue;
  let userId: string;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, queueConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        TypeOrmModule.forFeature([Video, Channel]),
        StorageModule,
        QueueModule,
      ],
      providers: [VideosService],
    }).compile();
    service = module.get(VideosService);
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
    videos = dataSource.getRepository(Video);
    queue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
  }, 30000);

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
    const user = await dataSource
      .getRepository(User)
      .save({ email: 'uploader@example.com', password: 'hashed' });
    await dataSource.getRepository(Channel).save({
      name: 'Uploader',
      nickname: 'uploader',
      user_id: user.id,
    });
    userId = user.id;
  });

  it('should create a draft, complete the upload and move the video to processing', async () => {
    const body = Buffer.alloc(1024, 3);
    const { video, upload } = await service.createDraft(userId, {
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      sizeBytes: body.length,
    });

    const draft = await videos.findOneByOrFail({ id: video.id });
    expect(draft.status).toBe(VideoStatus.DRAFT);
    expect(draft.upload_id).toBe(upload.uploadId);
    expect(draft.short_id).toHaveLength(11);

    const [part] = await service.presignParts(userId, video.short_id, [1]);
    const etag = await putSignedPart(part.url, body);
    await service.completeUpload(userId, video.short_id, [
      { partNumber: 1, etag },
    ]);

    const done = await videos.findOneByOrFail({ id: video.id });
    expect(done.status).toBe(VideoStatus.PROCESSING);
    expect(done.upload_id).toBeNull();
    expect(await queue.getJob(video.id)).toBeDefined();
    await storage.deleteObject(video.storage_key);
  });

  it('should fail the video and delete the object when the uploaded size differs', async () => {
    const { video } = await service.createDraft(userId, {
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 2048,
    });
    const [part] = await service.presignParts(userId, video.short_id, [1]);
    const etag = await putSignedPart(part.url, Buffer.alloc(1024, 3));

    await expect(
      service.completeUpload(userId, video.short_id, [{ partNumber: 1, etag }]),
    ).rejects.toMatchObject({ errorCode: 'UPLOAD_SIZE_MISMATCH' });

    const failed = await videos.findOneByOrFail({ id: video.id });
    expect(failed.status).toBe(VideoStatus.FAILED);
    await expect(storage.headObject(video.storage_key)).rejects.toMatchObject({
      name: 'NotFound',
    });
  });

  it('should delete the draft on abortUpload', async () => {
    const { video } = await service.createDraft(userId, {
      filename: 'clip.mp4',
      mimeType: 'video/mp4',
      sizeBytes: 10,
    });

    await service.abortUpload(userId, video.short_id);

    expect(await videos.countBy({ id: video.id })).toBe(0);
  });
});
