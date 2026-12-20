import { Job, UnrecoverableError } from 'bullmq';
import { Repository } from 'typeorm';
import { VIDEO_PROCESS_JOB } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';
import { FfmpegError, FfmpegService, ProbeResult } from './ffmpeg.service';
import { VideoProcessor } from './video.processor';

const VIDEO_ID = 'video-1';

const probeResult: ProbeResult = {
  format: { duration: '120.5' },
  streams: [
    { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
    { codec_type: 'audio', codec_name: 'aac' },
  ],
};

function job(overrides: Partial<Job> = {}): Job {
  return {
    name: VIDEO_PROCESS_JOB,
    data: { videoId: VIDEO_ID },
    opts: { attempts: 3 },
    attemptsMade: 1,
    ...overrides,
  } as Job;
}

describe('VideoProcessor', () => {
  let processor: VideoProcessor;
  let findOneBy: jest.Mock;
  let update: jest.Mock;
  let presignGet: jest.Mock;
  let putObject: jest.Mock;
  let probe: jest.Mock;
  let extractFrame: jest.Mock;

  beforeEach(() => {
    findOneBy = jest.fn().mockResolvedValue(
      Object.assign(new Video(), {
        id: VIDEO_ID,
        status: VideoStatus.PROCESSING,
        storage_key: 'videos/video-1/original',
      }),
    );
    update = jest.fn().mockResolvedValue(undefined);
    presignGet = jest.fn().mockResolvedValue('http://minio:9000/signed');
    putObject = jest.fn().mockResolvedValue(undefined);
    probe = jest.fn().mockResolvedValue(probeResult);
    extractFrame = jest.fn().mockResolvedValue(Buffer.from('jpeg'));
    processor = new VideoProcessor(
      { findOneBy, update } as unknown as Repository<Video>,
      { presignGet, putObject } as unknown as StorageService,
      { probe, extractFrame } as unknown as FfmpegService,
    );
  });

  it('should store metadata and the thumbnail and mark the video ready', async () => {
    await processor.process(job());

    expect(presignGet).toHaveBeenCalledWith('videos/video-1/original', {
      client: 'internal',
      ttlSeconds: 7200,
    });
    expect(extractFrame).toHaveBeenCalledWith('http://minio:9000/signed', 5);
    expect(putObject).toHaveBeenCalledWith(
      'thumbnails/video-1.jpg',
      Buffer.from('jpeg'),
      'image/jpeg',
    );
    expect(update).toHaveBeenCalledWith(VIDEO_ID, {
      status: VideoStatus.READY,
      duration_seconds: 120.5,
      width: 1920,
      height: 1080,
      video_codec: 'h264',
      audio_codec: 'aac',
      thumbnail_key: 'thumbnails/video-1.jpg',
      failure_reason: null,
    });
  });

  it('should take the frame at 10% of the duration for short videos', async () => {
    probe.mockResolvedValue({ ...probeResult, format: { duration: '20' } });

    await processor.process(job());

    expect(extractFrame).toHaveBeenCalledWith('http://minio:9000/signed', 2);
  });

  it('should do nothing when the video is no longer processing', async () => {
    findOneBy.mockResolvedValue({ id: VIDEO_ID, status: VideoStatus.READY });

    await processor.process(job());

    expect(probe).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('should fail without retry when the file has no video stream', async () => {
    probe.mockResolvedValue({
      format: { duration: '3' },
      streams: [{ codec_type: 'audio', codec_name: 'aac' }],
    });

    await expect(processor.process(job())).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(update).toHaveBeenCalledWith(
      { id: VIDEO_ID, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.FAILED,
        failure_reason: 'File has no video stream',
      },
    );
  });

  it('should fail without retry when ffprobe reports invalid data', async () => {
    probe.mockRejectedValue(
      new FfmpegError(
        'ffprobe',
        1,
        'pipe: Invalid data found when processing input',
      ),
    );

    await expect(processor.process(job())).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(update).toHaveBeenCalledWith(
      { id: VIDEO_ID, status: VideoStatus.PROCESSING },
      expect.objectContaining({ status: VideoStatus.FAILED }),
    );
  });

  it('should rethrow a transient error so BullMQ retries, without failing the video', async () => {
    probe.mockRejectedValue(
      new FfmpegError('ffprobe', 1, 'Connection refused'),
    );

    await expect(processor.process(job())).rejects.toBeInstanceOf(FfmpegError);
    expect(update).not.toHaveBeenCalled();
  });

  it('should mark the video failed when the last attempt fails', async () => {
    await processor.onFailed(
      job({ attemptsMade: 3 }),
      new Error('Connection refused'),
    );

    expect(update).toHaveBeenCalledWith(
      { id: VIDEO_ID, status: VideoStatus.PROCESSING },
      { status: VideoStatus.FAILED, failure_reason: 'Connection refused' },
    );
  });

  it('should keep the video processing when retries remain', async () => {
    await processor.onFailed(
      job({ attemptsMade: 1 }),
      new Error('Connection refused'),
    );

    expect(update).not.toHaveBeenCalled();
  });
});
