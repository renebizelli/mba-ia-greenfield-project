import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { makeTestMp4 } from '../test/video-fixtures';
import { FfmpegError, FfmpegService } from './ffmpeg.service';

describe('FfmpegService (real binaries + MinIO)', () => {
  let module: TestingModule;
  let ffmpeg: FfmpegService;
  let storage: StorageService;
  const key = `test/${randomUUID()}/original`;
  const junkKey = `test/${randomUUID()}/junk`;
  let url: string;
  let junkUrl: string;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
      providers: [FfmpegService],
    }).compile();
    ffmpeg = module.get(FfmpegService);
    storage = module.get(StorageService);
    await storage.putObject(key, makeTestMp4(2, 320, 240), 'video/mp4');
    await storage.putObject(junkKey, Buffer.alloc(4096, 1), 'video/mp4');
    url = await storage.presignGet(key, {
      client: 'internal',
      ttlSeconds: 300,
    });
    junkUrl = await storage.presignGet(junkKey, {
      client: 'internal',
      ttlSeconds: 300,
    });
  }, 60000);

  afterAll(async () => {
    await storage.deleteObject(key);
    await storage.deleteObject(junkKey);
    await module.close();
  });

  it('should read duration, size and codecs from a presigned URL', async () => {
    const probe = await ffmpeg.probe(url);

    const video = probe.streams.find((s) => s.codec_type === 'video');
    const audio = probe.streams.find((s) => s.codec_type === 'audio');
    expect(Number(probe.format.duration)).toBeCloseTo(2, 0);
    expect(video).toMatchObject({
      codec_name: 'h264',
      width: 320,
      height: 240,
    });
    expect(audio?.codec_name).toBe('aac');
  });

  it('should extract a JPEG frame', async () => {
    const frame = await ffmpeg.extractFrame(url, 0.2);

    expect(frame.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    expect(frame.length).toBeGreaterThan(1000);
  });

  it('should throw FfmpegError with stderr for a file that is not a video', async () => {
    await expect(ffmpeg.probe(junkUrl)).rejects.toBeInstanceOf(FfmpegError);
    await expect(ffmpeg.probe(junkUrl)).rejects.toMatchObject({
      stderr: expect.stringMatching(/Invalid data found/i) as unknown,
    });
  });
});
