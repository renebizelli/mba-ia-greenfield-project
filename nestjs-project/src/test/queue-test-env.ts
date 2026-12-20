// Jest setup file (after dotenv): isolates test queues from the running
// video-worker container, which consumes the default "bull" prefix.
process.env.QUEUE_PREFIX = 'bull-test';
