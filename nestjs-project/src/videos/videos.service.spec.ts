import { S3ServiceException } from '@aws-sdk/client-s3';
import { BadRequestException } from '@nestjs/common';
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
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosService } from './videos.service';

const USER_ID = 'user-1';
const SHORT_ID = 'abcDEF123_-';

function s3Error(name: string): S3ServiceException {
  return new S3ServiceException({
    name,
    $fault: 'client',
    $metadata: {},
    message: name,
  });
}

function shortIdCollision(): QueryFailedError {
  return new QueryFailedError('INSERT', [], {
    code: '23505',
    detail: 'Key (short_id)=(x) already exists.',
  } as unknown as Error);
}

function buildVideo(overrides: Partial<Video> = {}): Video {
  return Object.assign(new Video(), {
    id: 'video-1',
    short_id: SHORT_ID,
    channel_id: 'channel-1',
    status: VideoStatus.DRAFT,
    size_bytes: 100,
    storage_key: 'videos/video-1/original',
    upload_id: 'upload-1',
    ...overrides,
  });
}

describe('VideosService (upload)', () => {
  let service: VideosService;
  let videos: jest.Mocked<
    Pick<Repository<Video>, 'findOne' | 'save' | 'create' | 'update' | 'delete'>
  >;
  let channels: jest.Mocked<Pick<Repository<Channel>, 'findOneByOrFail'>>;
  let storage: jest.Mocked<StorageService>;
  let producer: jest.Mocked<Pick<VideoProcessingProducer, 'enqueueProcess'>>;

  beforeEach(() => {
    videos = {
      findOne: jest.fn(),
      save: jest.fn((v) => Promise.resolve(v as Video)),
      create: jest.fn((v) => v as Video),
      update: jest.fn(),
      delete: jest.fn(),
    } as unknown as typeof videos;
    channels = {
      findOneByOrFail: jest
        .fn()
        .mockResolvedValue({ id: 'channel-1' } as Channel),
    };
    storage = {
      createMultipartUpload: jest.fn().mockResolvedValue('upload-1'),
      presignUploadParts: jest.fn().mockResolvedValue([]),
      completeMultipartUpload: jest.fn().mockResolvedValue(undefined),
      abortMultipartUpload: jest.fn().mockResolvedValue(undefined),
      headObject: jest.fn().mockResolvedValue({ sizeBytes: 100 }),
      deleteObject: jest.fn().mockResolvedValue(undefined),
      presignGet: jest.fn().mockResolvedValue('https://storage/signed'),
    } as unknown as jest.Mocked<StorageService>;
    producer = { enqueueProcess: jest.fn().mockResolvedValue(undefined) };
    service = new VideosService(
      videos as unknown as Repository<Video>,
      channels as unknown as Repository<Channel>,
      storage,
      producer as unknown as VideoProcessingProducer,
    );
  });

  describe('createDraft', () => {
    const input = {
      filename: 'clip.mp4',
      mimeType: 'video/mp4' as const,
      sizeBytes: 64 * 1024 ** 2 + 1,
    };

    it('should save a draft with the upload id and return the part plan', async () => {
      const result = await service.createDraft(USER_ID, input);

      expect(result.upload).toEqual({
        uploadId: 'upload-1',
        partSize: 67108864,
        partCount: 2,
      });
      expect(result.video).toMatchObject({
        channel_id: 'channel-1',
        status: VideoStatus.DRAFT,
        upload_id: 'upload-1',
        storage_key: `videos/${result.video.id}/original`,
      });
      expect(result.video.short_id).toHaveLength(11);
    });

    it('should retry with a new short id after a unique collision', async () => {
      videos.save
        .mockRejectedValueOnce(shortIdCollision())
        .mockImplementationOnce((v) => Promise.resolve(v as Video));

      await service.createDraft(USER_ID, input);

      expect(videos.save).toHaveBeenCalledTimes(2);
      const [first, second] = videos.create.mock.calls.map(
        ([v]) => (v as Video).short_id,
      );
      expect(first).not.toBe(second);
    });

    it('should abort the multipart upload when the insert fails', async () => {
      videos.save.mockRejectedValue(new Error('db down'));

      await expect(service.createDraft(USER_ID, input)).rejects.toThrow(
        'db down',
      );
      expect(storage.abortMultipartUpload.mock.calls).toHaveLength(1);
    });
  });

  describe('owner and status checks', () => {
    it('should throw VIDEO_NOT_FOUND when the caller does not own the video', async () => {
      videos.findOne.mockResolvedValue(null);

      await expect(
        service.presignParts(USER_ID, SHORT_ID, [1]),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
      expect(videos.findOne).toHaveBeenCalledWith({
        where: { short_id: SHORT_ID, channel: { user_id: USER_ID } },
      });
    });

    it('should throw VIDEO_NOT_UPLOADABLE for a video that is not draft', async () => {
      videos.findOne.mockResolvedValue(
        buildVideo({ status: VideoStatus.PROCESSING, upload_id: null }),
      );

      await expect(
        service.completeUpload(USER_ID, SHORT_ID, []),
      ).rejects.toBeInstanceOf(VideoNotUploadableException);
    });

    it('should reject part numbers above the part count', async () => {
      videos.findOne.mockResolvedValue(buildVideo({ size_bytes: 100 }));

      await expect(
        service.presignParts(USER_ID, SHORT_ID, [1, 2]),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('completeUpload', () => {
    const parts = [{ partNumber: 1, etag: '"e1"' }];

    it('should move the video to processing and enqueue the job when sizes match', async () => {
      videos.findOne.mockResolvedValue(buildVideo());

      const result = await service.completeUpload(USER_ID, SHORT_ID, parts);

      expect(result.status).toBe(VideoStatus.PROCESSING);
      expect(result.upload_id).toBeNull();
      expect(producer.enqueueProcess).toHaveBeenCalledWith('video-1');
    });

    it('should fail the video, delete the object and throw UPLOAD_SIZE_MISMATCH when sizes differ', async () => {
      videos.findOne.mockResolvedValue(buildVideo());
      storage.headObject.mockResolvedValue({ sizeBytes: 99 });

      await expect(
        service.completeUpload(USER_ID, SHORT_ID, parts),
      ).rejects.toBeInstanceOf(UploadSizeMismatchException);
      expect(storage.deleteObject.mock.calls).toEqual([
        ['videos/video-1/original'],
      ]);
      expect(videos.update).toHaveBeenCalledWith(
        'video-1',
        expect.objectContaining({
          status: VideoStatus.FAILED,
          upload_id: null,
        }),
      );
      expect(producer.enqueueProcess).not.toHaveBeenCalled();
    });

    it('should throw UPLOAD_INCOMPLETE when storage rejects the part list', async () => {
      videos.findOne.mockResolvedValue(buildVideo());
      storage.completeMultipartUpload.mockRejectedValue(s3Error('InvalidPart'));

      await expect(
        service.completeUpload(USER_ID, SHORT_ID, parts),
      ).rejects.toBeInstanceOf(UploadIncompleteException);
    });
  });

  describe('abortUpload', () => {
    it('should abort the multipart upload and delete the draft', async () => {
      videos.findOne.mockResolvedValue(buildVideo());

      await service.abortUpload(USER_ID, SHORT_ID);

      expect(storage.abortMultipartUpload.mock.calls).toEqual([
        ['videos/video-1/original', 'upload-1'],
      ]);
      expect(videos.delete).toHaveBeenCalledWith('video-1');
    });

    it('should throw VIDEO_NOT_UPLOADABLE for a processing video', async () => {
      videos.findOne.mockResolvedValue(
        buildVideo({ status: VideoStatus.PROCESSING }),
      );

      await expect(
        service.abortUpload(USER_ID, SHORT_ID),
      ).rejects.toBeInstanceOf(VideoNotUploadableException);
      expect(videos.delete).not.toHaveBeenCalled();
    });
  });

  describe('playback (read)', () => {
    it('should return a public presigned stream URL for a ready video', async () => {
      videos.findOne.mockResolvedValue(
        buildVideo({ status: VideoStatus.READY }),
      );

      const result = await service.getStreamUrl(USER_ID, SHORT_ID);

      expect(result.url).toBe('https://storage/signed');
      expect(result.expiresAt.getTime()).toBeGreaterThan(Date.now());
      expect(storage.presignGet.mock.calls).toEqual([
        ['videos/video-1/original', { client: 'public', ttlSeconds: 3600 }],
      ]);
    });

    it('should sign the download with the original filename', async () => {
      videos.findOne.mockResolvedValue(
        buildVideo({ status: VideoStatus.READY, original_filename: 'a.mp4' }),
      );

      await service.getDownloadUrl(USER_ID, SHORT_ID);

      expect(storage.presignGet.mock.calls[0][1]).toEqual({
        client: 'public',
        ttlSeconds: 3600,
        downloadFilename: 'a.mp4',
      });
    });

    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.FAILED])(
      'should throw VIDEO_NOT_READY for a %s video',
      async (status) => {
        videos.findOne.mockResolvedValue(buildVideo({ status }));

        await expect(
          service.getStreamUrl(USER_ID, SHORT_ID),
        ).rejects.toBeInstanceOf(VideoNotReadyException);
        await expect(
          service.getDownloadUrl(USER_ID, SHORT_ID),
        ).rejects.toBeInstanceOf(VideoNotReadyException);
      },
    );

    it('should throw VIDEO_NOT_FOUND for a non-owner before checking status', async () => {
      videos.findOne.mockResolvedValue(null);

      await expect(
        service.getDownloadUrl(USER_ID, SHORT_ID),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });

    it('should return a null thumbnail URL when there is no thumbnail', async () => {
      expect(
        await service.getThumbnailUrl(buildVideo({ thumbnail_key: null })),
      ).toBeNull();
      expect(storage.presignGet.mock.calls).toHaveLength(0);
    });

    it('should sign the thumbnail when it exists', async () => {
      expect(
        await service.getThumbnailUrl(
          buildVideo({ thumbnail_key: 'thumbnails/video-1.jpg' }),
        ),
      ).toBe('https://storage/signed');
    });
  });
});
