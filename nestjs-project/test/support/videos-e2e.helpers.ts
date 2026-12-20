import { INestApplication } from '@nestjs/common';
import { request as httpRequest } from 'http';
import request from 'supertest';
import { App } from 'supertest/types';
import { AuthService } from '../../src/auth/auth.service';

/**
 * Registers, confirms and logs in a user; returns the access token.
 * The confirmation mail is intercepted so no inbox is needed.
 */
export async function registerAndLogin(
  app: INestApplication<App>,
  email: string,
  password = 'password123',
): Promise<string> {
  const authService = app.get(AuthService);
  const mailService = (
    authService as unknown as {
      mailService: { sendConfirmationEmail: (...a: string[]) => Promise<void> };
    }
  ).mailService;
  let token = '';
  jest
    .spyOn(mailService, 'sendConfirmationEmail')
    .mockImplementationOnce((_e: string, _n: string, t: string) => {
      token = t;
      return Promise.resolve();
    });
  await request(app.getHttpServer())
    .post('/auth/register')
    .send({ email, password })
    .expect(201);
  await request(app.getHttpServer())
    .get('/auth/confirm-email')
    .query({ token })
    .expect(204);
  const res = await request(app.getHttpServer())
    .post('/auth/login')
    .send({ email, password })
    .expect(200);
  return (res.body as { access_token: string }).access_token;
}

/**
 * Sends a request to a URL signed for STORAGE_PUBLIC_ENDPOINT (the browser
 * host, e.g. localhost:9000). Inside the test container that host is not the
 * storage, so the request goes to STORAGE_ENDPOINT and keeps the signed Host
 * header, as the browser would send it. fetch() drops Host, so use http.
 */
export function requestSignedUrl(
  url: string,
  options: { method: 'GET' | 'PUT'; body?: Buffer; range?: string },
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const signed = new URL(url);
    const internal = new URL(process.env.STORAGE_ENDPOINT as string);
    const headers: Record<string, string | number> = { host: signed.host };
    if (options.body) headers['content-length'] = options.body.length;
    if (options.range) headers.range = options.range;
    const req = httpRequest(
      {
        hostname: internal.hostname,
        port: internal.port,
        path: signed.pathname + signed.search,
        method: options.method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as Record<string, string>,
            body: Buffer.concat(chunks),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}
