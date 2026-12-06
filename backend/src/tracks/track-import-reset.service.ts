import { Inject, Injectable } from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';

export const TRACK_IMPORT_CHANNEL = 'track:imported';

@Injectable()
export class TrackImportResetService {
  constructor(@Inject(REDIS_CLIENT) private readonly redis: Redis) {}

  async flushLeaderboardState(): Promise<number> {
    let cursor = '0';
    let deletedKeys = 0;
    do {
      const [nextCursor, keys] = await this.redis.scan(
        cursor,
        'MATCH',
        'leaderboard:*',
        'COUNT',
        100,
      );
      if (keys.length > 0) {
        deletedKeys += await this.redis.del(...keys);
      }
      cursor = nextCursor;
    } while (cursor !== '0');

    await this.redis.publish(TRACK_IMPORT_CHANNEL, String(Date.now()));
    return deletedKeys;
  }
}
