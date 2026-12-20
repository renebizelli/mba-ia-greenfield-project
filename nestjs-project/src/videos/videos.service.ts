import { S3ServiceException } from '@aws-sdk/client-s3';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { QueryFailedError, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  UploadIncompleteException,
  UploadSizeMismatchException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoNotUploadableException,
} from '../common/exceptions/domain.exception';
import { VideoProcessingProducer } from '../queue/video-processing.producer';
import {
  PresignedPart,
  StorageService,
  UploadedPart,
} from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { generateShortId } from './short-id.util';
import {
  AllowedVideoMimeType,
  originalStorageKey,
  PLAYBACK_URL_TTL_SECONDS,
  UPLOAD_PART_SIZE_BYTES,
} from './videos.constants';

const PG_UNIQUE_VIOLATION = '23505';
const SHORT_ID_MAX_ATTEMPTS = 5;
/** S3 error names that mean "the part list does not match the uploaded parts". */
const INCOMPLETE_UPLOAD_ERRORS = new Set([
  'InvalidPart',
  'InvalidPartOrder',
  'EntityTooSmall',
]);

export interface CreateVideoInput {
  filename: string;
  mimeType: AllowedVideoMimeType;
  sizeBytes: number;
}

export interface UploadSession {
  uploadId: string;
  partSize: number;
  partCount: number;
}

export interface CreatedDraft {
  video: Video;
  upload: UploadSession;
}

export interface PlaybackUrl {
  url: string;
  expiresAt: Date;
}

export const partCountFor = (sizeBytes: number) =>
  Math.ceil(sizeBytes / UPLOAD_PART_SIZE_BYTES);

function isShortIdCollision(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const driverError = err.driverError as { code?: string; detail?: string };
  return (
    driverError.code === PG_UNIQUE_VIOLATION &&
    (driverError.detail ?? '').includes('short_id')
  );
}

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    @InjectRepository(Video) private readonly videos: Repository<Video>,
    @InjectRepository(Channel) private readonly channels: Repository<Channel>,
    private readonly storage: StorageService,
    private readonly producer: VideoProcessingProducer,
  ) {}

  /** Pre-registers the video as `draft` and opens the S3 multipart upload. */
  async createDraft(
    userId: string,
    input: CreateVideoInput,
  ): Promise<CreatedDraft> {
    const channel = await this.channels.findOneByOrFail({ user_id: userId });
    const id = randomUUID();
    const storageKey = originalStorageKey(id);
    const uploadId = await this.storage.createMultipartUpload(
      storageKey,
      input.mimeType,
    );

    try {
      const video = await this.insertWithUniqueShortId({
        id,
        channel_id: channel.id,
        status: VideoStatus.DRAFT,
        original_filename: input.filename,
        mime_type: input.mimeType,
        size_bytes: input.sizeBytes,
        storage_key: storageKey,
        upload_id: uploadId,
      });
      return {
        video,
        upload: {
          uploadId,
          partSize: UPLOAD_PART_SIZE_BYTES,
          partCount: partCountFor(input.sizeBytes),
        },
      };
    } catch (err) {
      await this.storage
        .abortMultipartUpload(storageKey, uploadId)
        .catch(() => undefined);
      throw err;
    }
  }

  async presignParts(
    userId: string,
    shortId: string,
    partNumbers: number[],
  ): Promise<PresignedPart[]> {
    const video = await this.findOwnedUploadable(userId, shortId);
    const partCount = partCountFor(video.size_bytes);
    const outOfRange = partNumbers.filter((n) => n < 1 || n > partCount);
    if (outOfRange.length > 0) {
      throw new BadRequestException(
        `partNumbers must be between 1 and ${partCount}`,
      );
    }
    return this.storage.presignUploadParts(
      video.storage_key,
      video.upload_id as string,
      partNumbers,
    );
  }

  /**
   * Closes the multipart upload, checks the real size against the declared
   * size, then moves the video to `processing` and enqueues the job.
   */
  async completeUpload(
    userId: string,
    shortId: string,
    parts: UploadedPart[],
  ): Promise<Video> {
    const video = await this.findOwnedUploadable(userId, shortId);

    try {
      await this.storage.completeMultipartUpload(
        video.storage_key,
        video.upload_id as string,
        parts,
      );
    } catch (err) {
      if (
        err instanceof S3ServiceException &&
        INCOMPLETE_UPLOAD_ERRORS.has(err.name)
      ) {
        throw new UploadIncompleteException();
      }
      throw err;
    }

    const { sizeBytes } = await this.storage.headObject(video.storage_key);
    if (sizeBytes !== video.size_bytes) {
      await this.storage.deleteObject(video.storage_key);
      await this.videos.update(video.id, {
        status: VideoStatus.FAILED,
        upload_id: null,
        failure_reason: `Uploaded size ${sizeBytes} differs from declared size ${video.size_bytes}`,
      });
      throw new UploadSizeMismatchException();
    }

    video.status = VideoStatus.PROCESSING;
    video.upload_id = null;
    const saved = await this.videos.save(video);
    await this.producer.enqueueProcess(saved.id);
    return saved;
  }

  /** Cancels a draft: aborts the multipart upload and deletes the row. */
  async abortUpload(userId: string, shortId: string): Promise<void> {
    const video = await this.findOwned(userId, shortId);
    if (video.status !== VideoStatus.DRAFT) {
      throw new VideoNotUploadableException();
    }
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
    await this.videos.delete(video.id);
  }

  /** Presigned URL to play the original file; storage answers Range with 206. */
  async getStreamUrl(userId: string, shortId: string): Promise<PlaybackUrl> {
    const video = await this.findOwnedReady(userId, shortId);
    return this.playbackUrl(video.storage_key);
  }

  /** Presigned URL that makes the browser save the file under its original name. */
  async getDownloadUrl(userId: string, shortId: string): Promise<PlaybackUrl> {
    const video = await this.findOwnedReady(userId, shortId);
    return this.playbackUrl(video.storage_key, video.original_filename);
  }

  /** Presigned thumbnail URL, or null while the worker has not made one. */
  async getThumbnailUrl(video: Video): Promise<string | null> {
    if (!video.thumbnail_key) return null;
    return (await this.playbackUrl(video.thumbnail_key)).url;
  }

  /** Non-owners get the same 404 as a missing video, so ids are not probed. */
  async findOwned(userId: string, shortId: string): Promise<Video> {
    const video = await this.videos.findOne({
      where: { short_id: shortId, channel: { user_id: userId } },
    });
    if (!video) throw new VideoNotFoundException();
    return video;
  }

  private async findOwnedReady(
    userId: string,
    shortId: string,
  ): Promise<Video> {
    const video = await this.findOwned(userId, shortId);
    if (video.status !== VideoStatus.READY) throw new VideoNotReadyException();
    return video;
  }

  private async playbackUrl(
    key: string,
    downloadFilename?: string,
  ): Promise<PlaybackUrl> {
    const url = await this.storage.presignGet(key, {
      client: 'public',
      ttlSeconds: PLAYBACK_URL_TTL_SECONDS,
      downloadFilename,
    });
    return {
      url,
      expiresAt: new Date(Date.now() + PLAYBACK_URL_TTL_SECONDS * 1000),
    };
  }

  private async findOwnedUploadable(
    userId: string,
    shortId: string,
  ): Promise<Video> {
    const video = await this.findOwned(userId, shortId);
    if (video.status !== VideoStatus.DRAFT || !video.upload_id) {
      throw new VideoNotUploadableException();
    }
    return video;
  }

  private async insertWithUniqueShortId(data: Partial<Video>): Promise<Video> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.videos.save(
          this.videos.create({ ...data, short_id: generateShortId() }),
        );
      } catch (err) {
        if (!isShortIdCollision(err) || attempt >= SHORT_ID_MAX_ATTEMPTS) {
          throw err;
        }
        this.logger.warn(`short_id collision, retrying (attempt ${attempt})`);
      }
    }
  }
}
