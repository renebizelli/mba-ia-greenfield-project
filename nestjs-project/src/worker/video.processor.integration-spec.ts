import { getQueueToken } from '@nestjs/bullmq';
import { Test, TestingModule } from '@nestjs/testing';
import { Queue, QueueEvents } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { VideoProcessingProducer } from '../queue/video-processing.producer';
import { StorageService } from '../storage/storage.service';
import { cleanAllTables } from '../test/create-test-data-source';
import { makeTestMp4 } from '../test/video-fixtures';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { generateShortId } from '../videos/short-id.util';
import { WorkerModule } from './worker.module';

describe('VideoProcessor (DB + MinIO + Redis + ffmpeg)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let videos: Repository<Video>;
  let storage: StorageService;
  let producer: VideoProcessingProducer;
  let queue: Queue;
  let events: QueueEvents;
  let channel: Channel;
  const keys: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await module.init(); // starts the BullMQ worker
    dataSource = module.get(DataSource);
    videos = dataSource.getRepository(Video);
    storage = module.get(StorageService);
    producer = module.get(VideoProcessingProducer);
    queue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
    events = new QueueEvents(VIDEO_PROCESSING_QUEUE, {
      connection: queue.opts.connection,
      prefix: queue.opts.prefix,
    });
    await events.waitUntilReady();
  }, 60000);

  afterAll(async () => {
    await Promise.all(
      keys.map((key) => storage.deleteObject(key).catch(() => {})),
    );
    await events.close();
    await queue.obliterate({ force: true });
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
    const user = await dataSource
      .getRepository(User)
      .save({ email: 'worker@example.com', password: 'hashed' });
    channel = await dataSource
      .getRepository(Channel)
      .save({ name: 'Worker', nickname: 'worker', user_id: user.id });
  });

  async function seedProcessing(content: Buffer): Promise<Video> {
    const video = await videos.save(
      videos.create({
        short_id: generateShortId(),
        channel_id: channel.id,
        status: VideoStatus.PROCESSING,
        original_filename: 'clip.mp4',
        mime_type: 'video/mp4',
        size_bytes: content.length,
        storage_key: 'pending',
      }),
    );
    video.storage_key = `videos/${video.id}/original`;
    await videos.save(video);
    await storage.putObject(video.storage_key, content, 'video/mp4');
    keys.push(video.storage_key, `thumbnails/${video.id}.jpg`);
    return video;
  }

  async function processAndWait(videoId: string): Promise<void> {
    const finished = new Promise<void>((resolve) => {
      const done = ({ jobId }: { jobId: string }) => {
        if (jobId !== videoId) return;
        events.off('completed', done);
        events.off('failed', done);
        resolve();
      };
      events.on('completed', done);
      events.on('failed', done);
    });
    await producer.enqueueProcess(videoId);
    await finished;
    // onFailed runs on the worker side after the failed event is published.
    await new Promise((r) => setTimeout(r, 300));
  }

  it('should take a valid MP4 from processing to ready with metadata and thumbnail', async () => {
    const video = await seedProcessing(makeTestMp4(2, 320, 240));

    await processAndWait(video.id);

    const ready = await videos.findOneByOrFail({ id: video.id });
    expect(ready.status).toBe(VideoStatus.READY);
    expect(ready.duration_seconds).toBeCloseTo(2, 0);
    expect(ready).toMatchObject({
      width: 320,
      height: 240,
      video_codec: 'h264',
      audio_codec: 'aac',
      thumbnail_key: `thumbnails/${video.id}.jpg`,
    });
    const thumb = await storage.headObject(`thumbnails/${video.id}.jpg`);
    expect(thumb.contentType).toBe('image/jpeg');
    expect(thumb.sizeBytes).toBeGreaterThan(0);
  }, 60000);

  it('should fail a file that is not a video without retrying', async () => {
    const video = await seedProcessing(Buffer.alloc(8192, 1));

    await processAndWait(video.id);

    const failed = await videos.findOneByOrFail({ id: video.id });
    expect(failed.status).toBe(VideoStatus.FAILED);
    expect(failed.failure_reason).toMatch(/Invalid media/);
    const job = await queue.getJob(video.id);
    expect(job?.attemptsMade).toBe(1);
  }, 60000);

  it('should leave a ready video unchanged when its job runs again', async () => {
    const video = await seedProcessing(makeTestMp4(1));
    await videos.update(video.id, {
      status: VideoStatus.READY,
      thumbnail_key: 'thumbnails/keep.jpg',
    });

    await processAndWait(video.id);

    const after = await videos.findOneByOrFail({ id: video.id });
    expect(after.status).toBe(VideoStatus.READY);
    expect(after.thumbnail_key).toBe('thumbnails/keep.jpg');
  }, 60000);
});
