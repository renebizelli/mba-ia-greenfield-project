import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  VIDEO_CLEANUP_STALE_DRAFTS_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { cleanAllTables } from '../test/create-test-data-source';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { generateShortId } from '../videos/short-id.util';
import { VideoProcessor } from './video.processor';
import { WorkerModule } from './worker.module';

const HOUR_MS = 60 * 60 * 1000;

describe('Stale draft cleanup (DB + MinIO + Redis)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let videos: Repository<Video>;
  let storage: StorageService;
  let processor: VideoProcessor;
  let queue: Queue;
  let channel: Channel;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await module.init(); // runs onApplicationBootstrap → scheduler upsert
    dataSource = module.get(DataSource);
    videos = dataSource.getRepository(Video);
    storage = module.get(StorageService);
    processor = module.get(VideoProcessor);
    queue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
  }, 60000);

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource
      .getRepository(User)
      .save({ email: 'cleanup@example.com', password: 'hashed' });
    channel = await dataSource
      .getRepository(Channel)
      .save({ name: 'Cleanup', nickname: 'cleanup', user_id: user.id });
  });

  /** Creates a video with an open multipart upload and backdates it. */
  async function seed(status: VideoStatus, ageMs: number): Promise<Video> {
    const video = await videos.save(
      videos.create({
        short_id: generateShortId(),
        channel_id: channel.id,
        status,
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        size_bytes: 10,
        storage_key: `test/${generateShortId()}/original`,
      }),
    );
    video.upload_id = await storage.createMultipartUpload(
      video.storage_key,
      'video/mp4',
    );
    await videos.save(video);
    await dataSource.query(`UPDATE videos SET created_at = $2 WHERE id = $1`, [
      video.id,
      new Date(Date.now() - ageMs),
    ]);
    return video;
  }

  it('should remove a draft older than 24 h and abort its multipart upload', async () => {
    const stale = await seed(VideoStatus.DRAFT, 25 * HOUR_MS);

    expect(await processor.cleanupStaleDrafts()).toBe(1);

    expect(await videos.countBy({ id: stale.id })).toBe(0);
    await expect(
      storage.completeMultipartUpload(stale.storage_key, stale.upload_id!, [
        { partNumber: 1, etag: '"x"' },
      ]),
    ).rejects.toMatchObject({ name: 'NoSuchUpload' });
  });

  it('should keep recent drafts and old videos in any other status', async () => {
    const recent = await seed(VideoStatus.DRAFT, 1 * HOUR_MS);
    const processing = await seed(VideoStatus.PROCESSING, 48 * HOUR_MS);
    const failed = await seed(VideoStatus.FAILED, 48 * HOUR_MS);

    expect(await processor.cleanupStaleDrafts()).toBe(0);

    expect(
      await videos.countBy([
        { id: recent.id },
        { id: processing.id },
        { id: failed.id },
      ]),
    ).toBe(3);
    for (const v of [recent, processing, failed]) {
      await storage.abortMultipartUpload(v.storage_key, v.upload_id!);
    }
  });

  it('should not fail when run twice in a row or when the upload is already gone', async () => {
    const stale = await seed(VideoStatus.DRAFT, 25 * HOUR_MS);
    await storage.abortMultipartUpload(stale.storage_key, stale.upload_id!);

    await expect(processor.cleanupStaleDrafts()).resolves.toBe(1);
    await expect(processor.cleanupStaleDrafts()).resolves.toBe(0);
  });

  it('should register the hourly cleanup job scheduler on worker start', async () => {
    const scheduler = await queue.getJobScheduler(
      VIDEO_CLEANUP_STALE_DRAFTS_JOB,
    );

    expect(scheduler).toMatchObject({
      key: VIDEO_CLEANUP_STALE_DRAFTS_JOB,
      every: 3600000,
    });
  });
});
