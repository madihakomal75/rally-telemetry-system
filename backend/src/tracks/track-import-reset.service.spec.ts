import Redis from 'ioredis';
import { TrackImportResetService } from './track-import-reset.service';

describe('TrackImportResetService', () => {
  it('deletes leaderboard keys in scan batches and publishes the reset', async () => {
    const redis = {
      scan: jest
        .fn()
        .mockResolvedValueOnce(['12', ['leaderboard:track:1']])
        .mockResolvedValueOnce(['0', ['leaderboard:track:1:results']]),
      del: jest.fn().mockResolvedValue(1),
      publish: jest.fn().mockResolvedValue(1),
    };
    const service = new TrackImportResetService(redis as unknown as Redis);

    await expect(service.flushLeaderboardState()).resolves.toBe(2);

    expect(redis.scan).toHaveBeenNthCalledWith(
      1,
      '0',
      'MATCH',
      'leaderboard:*',
      'COUNT',
      100,
    );
    expect(redis.scan).toHaveBeenNthCalledWith(
      2,
      '12',
      'MATCH',
      'leaderboard:*',
      'COUNT',
      100,
    );
    expect(redis.publish).toHaveBeenCalledWith(
      'track:imported',
      expect.any(String),
    );
  });
});
