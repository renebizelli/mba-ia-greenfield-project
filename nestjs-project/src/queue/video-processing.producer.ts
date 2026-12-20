import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  VIDEO_PROCESS_ATTEMPTS,
  VIDEO_PROCESS_BACKOFF_DELAY_MS,
  VIDEO_PROCESS_JOB,
  VIDEO_PROCESSING_QUEUE,
  VideoProcessJobData,
} from './queue.constants';

@Injectable()
export class VideoProcessingProducer {
  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly queue: Queue<VideoProcessJobData>,
  ) {}

  /**
   * jobId = videoId makes the call idempotent: BullMQ ignores a second add
   * with an id that already exists in the queue.
   */
  async enqueueProcess(videoId: string): Promise<void> {
    await this.queue.add(
      VIDEO_PROCESS_JOB,
      { videoId },
      {
        jobId: videoId,
        attempts: VIDEO_PROCESS_ATTEMPTS,
        backoff: { type: 'exponential', delay: VIDEO_PROCESS_BACKOFF_DELAY_MS },
        removeOnComplete: true,
      },
    );
  }
}
