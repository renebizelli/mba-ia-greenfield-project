import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, OnApplicationBootstrap } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  STALE_DRAFT_CLEANUP_EVERY_MS,
  VIDEO_CLEANUP_STALE_DRAFTS_JOB,
  VIDEO_PROCESSING_QUEUE,
} from '../queue/queue.constants';

/**
 * Registers the hourly stale-draft cleanup when the worker starts. Upsert is
 * idempotent, so restarts or several workers keep a single scheduler.
 */
@Injectable()
export class VideoCleanupScheduler implements OnApplicationBootstrap {
  constructor(
    @InjectQueue(VIDEO_PROCESSING_QUEUE) private readonly queue: Queue,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      VIDEO_CLEANUP_STALE_DRAFTS_JOB,
      { every: STALE_DRAFT_CLEANUP_EVERY_MS },
      {
        name: VIDEO_CLEANUP_STALE_DRAFTS_JOB,
        opts: { removeOnComplete: true, removeOnFail: 100 },
      },
    );
  }
}
