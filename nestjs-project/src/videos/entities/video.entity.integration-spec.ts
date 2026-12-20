import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { generateShortId } from '../short-id.util';
import { Video, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let users: Repository<User>;
  let channels: Repository<Channel>;
  let videos: Repository<Video>;
  let counter = 0;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    users = dataSource.getRepository(User);
    channels = dataSource.getRepository(Channel);
    videos = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  async function createChannel(): Promise<Channel> {
    const n = ++counter;
    const user = await users.save(
      users.create({
        email: `video_user_${n}@example.com`,
        password: 'hashed',
      }),
    );
    return channels.save(
      channels.create({
        name: `Channel ${n}`,
        nickname: `video-channel-${n}`,
        user_id: user.id,
      }),
    );
  }

  function buildVideo(
    channelId: string,
    overrides: Partial<Video> = {},
  ): Partial<Video> {
    return {
      short_id: generateShortId(),
      channel_id: channelId,
      original_filename: 'clip.mp4',
      mime_type: 'video/mp4',
      size_bytes: 10737418240,
      storage_key: 'videos/x/original',
      ...overrides,
    };
  }

  it('should persist a video with status draft by default and numeric size', async () => {
    const channel = await createChannel();

    const saved = await videos.save(videos.create(buildVideo(channel.id)));
    const found = await videos.findOneByOrFail({ id: saved.id });

    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.size_bytes).toBe(10737418240);
    expect(found.upload_id).toBeNull();
    expect(found.duration_seconds).toBeNull();
  });

  it('should round-trip duration_seconds as a number with 3 decimals', async () => {
    const channel = await createChannel();

    const saved = await videos.save(
      videos.create(buildVideo(channel.id, { duration_seconds: 12.3456 })),
    );

    const found = await videos.findOneByOrFail({ id: saved.id });
    expect(found.duration_seconds).toBe(12.346);
  });

  it('should reject a second video with the same short_id', async () => {
    const channel = await createChannel();
    await videos.save(
      videos.create(buildVideo(channel.id, { short_id: 'AAAAAAAAAAA' })),
    );

    await expect(
      videos.save(
        videos.create(buildVideo(channel.id, { short_id: 'AAAAAAAAAAA' })),
      ),
    ).rejects.toThrow(QueryFailedError);
  });

  it('should reject a video whose channel does not exist', async () => {
    await expect(
      videos.save(
        videos.create(buildVideo('00000000-0000-4000-8000-000000000000')),
      ),
    ).rejects.toThrow(QueryFailedError);
  });

  it('should delete the videos of a channel when the channel is deleted', async () => {
    const channel = await createChannel();
    await videos.save(videos.create(buildVideo(channel.id)));
    await videos.save(videos.create(buildVideo(channel.id)));

    await channels.delete(channel.id);

    expect(await videos.countBy({ channel_id: channel.id })).toBe(0);
  });
});
