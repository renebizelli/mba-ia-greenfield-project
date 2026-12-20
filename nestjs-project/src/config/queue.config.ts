import { registerAs } from '@nestjs/config';

export default registerAs('queue', () => ({
  host: process.env.REDIS_HOST as string,
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
  /** Key prefix of every queue; tests use their own so a running worker never takes their jobs. */
  prefix: process.env.QUEUE_PREFIX || 'bull',
}));
