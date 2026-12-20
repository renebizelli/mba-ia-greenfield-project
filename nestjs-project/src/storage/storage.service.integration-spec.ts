import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { request } from 'http';
import storageConfig from '../config/storage.config';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

const MIN_PART_SIZE = 5 * 1024 * 1024;

describe('StorageService (MinIO)', () => {
  let storage: StorageService;
  let close: () => Promise<void>;
  const createdKeys: string[] = [];

  const newKey = () => {
    const key = `test/${randomUUID()}/original`;
    createdKeys.push(key);
    return key;
  };

  // The public client signs for STORAGE_PUBLIC_ENDPOINT (the browser host).
  // From inside the container, send the request to the MinIO service but keep
  // the signed Host header, as the browser would. fetch() drops Host, so use http.
  const uploadPart = (url: string, body: Buffer) =>
    new Promise<string>((resolve, reject) => {
      const signed = new URL(url);
      const internal = new URL(process.env.STORAGE_ENDPOINT as string);
      const req = request(
        {
          hostname: internal.hostname,
          port: internal.port,
          path: signed.pathname + signed.search,
          method: 'PUT',
          headers: { host: signed.host, 'content-length': body.length },
        },
        (res) => {
          res.resume();
          res.on('end', () =>
            res.statusCode === 200
              ? resolve(res.headers.etag as string)
              : reject(new Error(`upload part returned ${res.statusCode}`)),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
    }).compile();
    storage = module.get(StorageService);
    close = () => module.close();
  });

  afterAll(async () => {
    await Promise.all(
      createdKeys.map((key) => storage.deleteObject(key).catch(() => {})),
    );
    await close();
  });

  it('should assemble a 2-part multipart upload into one object of the summed size', async () => {
    const key = newKey();
    const part1 = Buffer.alloc(MIN_PART_SIZE, 1);
    const part2 = Buffer.alloc(1024, 2);
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');

    const urls = await storage.presignUploadParts(key, uploadId, [1, 2]);
    const etag1 = await uploadPart(urls[0].url, part1);
    const etag2 = await uploadPart(urls[1].url, part2);
    await storage.completeMultipartUpload(key, uploadId, [
      { partNumber: 2, etag: etag2 },
      { partNumber: 1, etag: etag1 },
    ]);

    const head = await storage.headObject(key);
    expect(head.sizeBytes).toBe(part1.length + part2.length);
    expect(head.contentType).toBe('video/mp4');
  });

  it('should make the upload id unusable after abortMultipartUpload', async () => {
    const key = newKey();
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');

    await storage.abortMultipartUpload(key, uploadId);

    await expect(
      storage.completeMultipartUpload(key, uploadId, [
        { partNumber: 1, etag: '"x"' },
      ]),
    ).rejects.toMatchObject({ name: 'NoSuchUpload' });
  });

  it('should sign with the public host for the public client and the internal host for the internal client', async () => {
    const key = newKey();
    const publicUrl = await storage.presignGet(key, {
      client: 'public',
      ttlSeconds: 60,
    });
    const internalUrl = await storage.presignGet(key, {
      client: 'internal',
      ttlSeconds: 60,
    });

    expect(new URL(publicUrl).host).toBe(
      new URL(process.env.STORAGE_PUBLIC_ENDPOINT as string).host,
    );
    expect(new URL(internalUrl).host).toBe(
      new URL(process.env.STORAGE_ENDPOINT as string).host,
    );
  });

  it('should serve a Range request on a presigned GET with 206 Partial Content', async () => {
    const key = newKey();
    await storage.putObject(key, Buffer.alloc(4096, 7), 'video/mp4');
    const url = await storage.presignGet(key, {
      client: 'internal',
      ttlSeconds: 60,
    });

    const response = await fetch(url, { headers: { Range: 'bytes=0-99' } });

    expect(response.status).toBe(206);
    expect((await response.arrayBuffer()).byteLength).toBe(100);
  });

  it('should return Content-Disposition attachment when downloadFilename is given', async () => {
    const key = newKey();
    await storage.putObject(key, Buffer.alloc(10, 1), 'video/mp4');
    const url = await storage.presignGet(key, {
      client: 'internal',
      ttlSeconds: 60,
      downloadFilename: 'férias 2026.mp4',
    });

    const response = await fetch(url);

    expect(response.status).toBe(200);
    const disposition = response.headers.get('content-disposition') as string;
    expect(disposition).toMatch(/^attachment; filename="f_rias 2026\.mp4"/);
    expect(disposition).toContain("filename*=UTF-8''f%C3%A9rias%202026.mp4");
  });

  it('should report the stored size and remove the object on deleteObject', async () => {
    const key = newKey();
    await storage.putObject(key, Buffer.alloc(42, 1), 'image/jpeg');

    expect((await storage.headObject(key)).sizeBytes).toBe(42);
    await storage.deleteObject(key);
    await expect(storage.headObject(key)).rejects.toMatchObject({
      name: 'NotFound',
    });
  });
});
