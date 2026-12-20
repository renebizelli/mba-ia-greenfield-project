import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { VIDEO_PROCESSING_QUEUE } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import { WorkerModule } from './worker.module';

describe('WorkerModule', () => {
  it('should compile with storage and the queue and without an HTTP layer', async () => {
    const module = await Test.createTestingModule({
      imports: [WorkerModule],
    })
      .overrideProvider(getQueueToken(VIDEO_PROCESSING_QUEUE))
      .useValue({ add: jest.fn() })
      .compile();

    expect(module.get(StorageService)).toBeInstanceOf(StorageService);
    await module.close();
  }, 30000);
});
