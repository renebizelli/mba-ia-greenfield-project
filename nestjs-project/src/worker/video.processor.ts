import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { S3ServiceException } from '@aws-sdk/client-s3';
import { Job, UnrecoverableError } from 'bullmq';
import { LessThan, Repository } from 'typeorm';
import {
  STALE_DRAFT_MAX_AGE_MS,
  VIDEO_CLEANUP_STALE_DRAFTS_JOB,
  VIDEO_PROCESS_JOB,
  VIDEO_PROCESSING_QUEUE,
  VideoProcessJobData,
} from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { thumbnailStorageKey } from '../videos/videos.constants';
import { FfmpegError, FfmpegService, ProbeResult } from './ffmpeg.service';

/** The worker reads the original through a URL that must outlive ffprobe/ffmpeg. */
const SOURCE_URL_TTL_SECONDS = 2 * 3600;
const THUMBNAIL_MAX_OFFSET_SECONDS = 5;
const THUMBNAIL_OFFSET_RATIO = 0.1;
const FAILURE_REASON_MAX_CHARS = 1000;

/** ffprobe/ffmpeg messages that mean the file itself is not a usable video. */
const INVALID_MEDIA_PATTERNS = [
  /Invalid data found when processing input/i,
  /moov atom not found/i,
  /could not find codec parameters/i,
];

@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(
    @InjectRepository(Video) private readonly videos: Repository<Video>,
    private readonly storage: StorageService,
    private readonly ffmpeg: FfmpegService,
  ) {
    super();
  }

  async process(job: Job): Promise<void> {
    switch (job.name) {
      case VIDEO_PROCESS_JOB:
        return this.processVideo((job.data as VideoProcessJobData).videoId);
      case VIDEO_CLEANUP_STALE_DRAFTS_JOB:
        await this.cleanupStaleDrafts();
        return;
      default:
        throw new UnrecoverableError(`Unknown job name: ${job.name}`);
    }
  }

  /**
   * Idempotent: a retried or duplicated job for a video that is no longer
   * `processing` does nothing.
   */
  private async processVideo(videoId: string): Promise<void> {
    const video = await this.videos.findOneBy({ id: videoId });
    if (!video || video.status !== VideoStatus.PROCESSING) {
      this.logger.log(`Skip ${videoId}: not in processing state`);
      return;
    }

    // Internal client: the worker reaches storage on the Docker network.
    const sourceUrl = await this.storage.presignGet(video.storage_key, {
      client: 'internal',
      ttlSeconds: SOURCE_URL_TTL_SECONDS,
    });

    const probe = await this.runMedia(videoId, () =>
      this.ffmpeg.probe(sourceUrl),
    );
    const videoStream = probe.streams.find((s) => s.codec_type === 'video');
    if (!videoStream) {
      return this.failPermanently(videoId, 'File has no video stream');
    }
    const audioStream = probe.streams.find((s) => s.codec_type === 'audio');
    const duration = durationOf(probe);

    const frame = await this.runMedia(videoId, () =>
      this.ffmpeg.extractFrame(
        sourceUrl,
        Math.min(
          duration * THUMBNAIL_OFFSET_RATIO,
          THUMBNAIL_MAX_OFFSET_SECONDS,
        ),
      ),
    );
    const thumbnailKey = thumbnailStorageKey(videoId);
    await this.storage.putObject(thumbnailKey, frame, 'image/jpeg');

    await this.videos.update(videoId, {
      status: VideoStatus.READY,
      duration_seconds: duration,
      width: videoStream.width ?? null,
      height: videoStream.height ?? null,
      video_codec: videoStream.codec_name ?? null,
      audio_codec: audioStream?.codec_name ?? null,
      thumbnail_key: thumbnailKey,
      failure_reason: null,
    });
    this.logger.log(`Video ${videoId} is ready (${duration}s)`);
  }

  /**
   * Removes drafts whose upload never completed: aborts the multipart upload
   * (frees the stored parts) and deletes the row. Safe to run repeatedly.
   */
  async cleanupStaleDrafts(): Promise<number> {
    const stale = await this.videos.find({
      where: {
        status: VideoStatus.DRAFT,
        created_at: LessThan(new Date(Date.now() - STALE_DRAFT_MAX_AGE_MS)),
      },
    });
    for (const video of stale) {
      if (video.upload_id) {
        try {
          await this.storage.abortMultipartUpload(
            video.storage_key,
            video.upload_id,
          );
        } catch (err) {
          if (
            !(err instanceof S3ServiceException && err.name === 'NoSuchUpload')
          ) {
            throw err;
          }
        }
      }
      await this.videos.delete({ id: video.id, status: VideoStatus.DRAFT });
    }
    if (stale.length > 0) {
      this.logger.log(`Removed ${stale.length} stale draft(s)`);
    }
    return stale.length;
  }

  /** Connection or script errors of the BullMQ worker: log, do not crash. */
  @OnWorkerEvent('error')
  onError(error: Error): void {
    this.logger.error(`Worker error: ${error.message}`, error.stack);
  }

  /** Last retry used up: the video will not be processed, so mark it failed. */
  @OnWorkerEvent('failed')
  async onFailed(job: Job | undefined, error: Error): Promise<void> {
    if (!job || job.name !== VIDEO_PROCESS_JOB) return;
    const attempts = job.opts.attempts ?? 1;
    const finalFailure =
      error instanceof UnrecoverableError || job.attemptsMade >= attempts;
    if (!finalFailure) return;
    const { videoId } = job.data as VideoProcessJobData;
    await this.markFailed(videoId, error.message);
  }

  /** Runs ffprobe/ffmpeg; a broken file fails at once, anything else retries. */
  private async runMedia<T>(videoId: string, fn: () => Promise<T>) {
    try {
      return await fn();
    } catch (err) {
      if (
        err instanceof FfmpegError &&
        INVALID_MEDIA_PATTERNS.some((p) => p.test(err.stderr))
      ) {
        return this.failPermanently(videoId, `Invalid media: ${err.message}`);
      }
      throw err;
    }
  }

  private async failPermanently(
    videoId: string,
    reason: string,
  ): Promise<never> {
    await this.markFailed(videoId, reason);
    throw new UnrecoverableError(reason);
  }

  private async markFailed(videoId: string, reason: string): Promise<void> {
    await this.videos.update(
      { id: videoId, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.FAILED,
        failure_reason: reason.slice(0, FAILURE_REASON_MAX_CHARS),
      },
    );
  }
}

function durationOf(probe: ProbeResult): number {
  const fromFormat = Number(probe.format.duration);
  if (Number.isFinite(fromFormat) && fromFormat > 0) return fromFormat;
  const fromStream = Number(
    probe.streams.find((s) => s.codec_type === 'video')?.duration,
  );
  return Number.isFinite(fromStream) && fromStream > 0 ? fromStream : 0;
}
