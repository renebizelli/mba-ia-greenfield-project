import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import queueConfig from '../config/queue.config';
import {
  VIDEO_PROCESS_JOB,
  VIDEO_PROCESSING_QUEUE,
  VideoProcessJobData,
} from './queue.constants';
import { QueueModule } from './queue.module';
import { VideoProcessingProducer } from './video-processing.producer';

describe('VideoProcessingProducer (Redis)', () => {
  let module: TestingModule;
  let producer: VideoProcessingProducer;
  let queue: Queue<VideoProcessJobData>;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [queueConfig] }),
        QueueModule,
      ],
    }).compile();
    producer = module.get(VideoProcessingProducer);
    queue = module.get(getQueueToken(VIDEO_PROCESSING_QUEUE));
  });

  beforeEach(async () => {
    await queue.obliterate({ force: true });
  });

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await module.close();
  });

  it('should connect to the Redis service', async () => {
    const client = await queue.waitUntilReady();
    expect(client.status).toBe('ready');
    expect(client.options).toMatchObject({ host: process.env.REDIS_HOST });
    expect(queue.opts.prefix).toBe('bull-test');
  });

  it('should add a video.process job with the video id as job id, payload and 3 attempts', async () => {
    const videoId = randomUUID();

    await producer.enqueueProcess(videoId);

    const job = await queue.getJob(videoId);
    expect(job).toBeDefined();
    expect(job!.name).toBe(VIDEO_PROCESS_JOB);
    expect(job!.data).toEqual({ videoId });
    expect(job!.opts.attempts).toBe(3);
    expect(job!.opts.backoff).toEqual({ type: 'exponential', delay: 30000 });
  });

  it('should keep a single job when the same video id is enqueued twice', async () => {
    const videoId = randomUUID();

    await producer.enqueueProcess(videoId);
    await producer.enqueueProcess(videoId);

    expect(await queue.getWaitingCount()).toBe(1);
  });
});
