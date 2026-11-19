import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { REDIS_CLIENT } from '../redis/redis.module';
import { PenaltyService } from '../telemetry/penalty.service';
import { LeaderboardService } from './leaderboard.service';

describe('LeaderboardService', () => {
  let service: LeaderboardService;
  let scores: Map<string, number>;
  let results: Map<string, string>;
  let getPenaltySeconds: jest.Mock;
  let query: jest.Mock;
  let originalStageLengthM: string | undefined;

  const start = { checkpoint_id: 'START', sequence: 0, longitude: 67, latitude: 24 };
  const midpoint = {
    checkpoint_id: 'MIDPOINT',
    sequence: 1,
    longitude: 67.1,
    latitude: 24.1,
  };
  const finish = {
    checkpoint_id: 'FINISH',
    sequence: 2,
    longitude: 67.2,
    latitude: 24.2,
  };

  beforeEach(async () => {
    originalStageLengthM = process.env.STAGE_LENGTH_M;
    process.env.STAGE_LENGTH_M = '6000';
    scores = new Map();
    results = new Map();
    getPenaltySeconds = jest.fn().mockReturnValue(0);
    query = jest.fn().mockResolvedValue([start, midpoint, finish]);

    const redis = {
      hset: jest.fn(async (_key: string, vehicleId: string, value: string) => {
        results.set(vehicleId, value);
        return 1;
      }),
      zadd: jest.fn(
        async (_key: string, score: number, vehicleId: string) => {
          scores.set(vehicleId, score);
          return 1;
        },
      ),
      zrange: jest.fn(async () =>
        [...scores.entries()]
          .sort(([vehicleA, scoreA], [vehicleB, scoreB]) =>
            scoreA === scoreB
              ? vehicleA.localeCompare(vehicleB)
              : scoreA - scoreB,
          )
          .flatMap(([vehicleId, score]) => [vehicleId, String(score)]),
      ),
      hget: jest.fn(async (_key: string, vehicleId: string) =>
        results.get(vehicleId) ?? null,
      ),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LeaderboardService,
        { provide: REDIS_CLIENT, useValue: redis },
        {
          provide: DataSource,
          useValue: { query },
        },
        {
          provide: PenaltyService,
          useValue: { getTotalPenaltySecondsAt: getPenaltySeconds },
        },
      ],
    }).compile();

    service = module.get<LeaderboardService>(LeaderboardService);
  });

  afterEach(() => {
    if (originalStageLengthM === undefined) {
      delete process.env.STAGE_LENGTH_M;
    } else {
      process.env.STAGE_LENGTH_M = originalStageLengthM;
    }
  });

  const finishRace = async (
    vehicleId: string,
    startTimestamp: number,
    finishTimestamp: number,
  ) => {
    await service.processPoint(
      vehicleId,
      startTimestamp,
      start.latitude,
      start.longitude,
    );
    await service.processPoint(
      vehicleId,
      startTimestamp + 1_000,
      midpoint.latitude,
      midpoint.longitude,
    );
    return service.processPoint(
      vehicleId,
      finishTimestamp,
      finish.latitude,
      finish.longitude,
    );
  };

  it('ranks lower total times first', async () => {
    await finishRace('CAR_101', 1_000, 121_000);
    const ranking = await finishRace('CAR_102', 2_000, 102_000);

    expect(ranking?.map(({ vehicleId }) => vehicleId)).toEqual([
      'CAR_102',
      'CAR_101',
    ]);
  });

  it('uses the shared configured stage length for virtual checkpoint positions', async () => {
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        'track_stage.stage_fraction * checkpoint.fraction',
      ),
      [1, 6000],
    );
  });

  it('includes penalty seconds in the sorted-set score', async () => {
    getPenaltySeconds.mockImplementation((vehicleId: string) =>
      vehicleId === 'CAR_101' ? 20 : 0,
    );

    await finishRace('CAR_101', 1_000, 101_000);
    const ranking = await finishRace('CAR_102', 2_000, 112_000);

    expect(ranking).toEqual([
      {
        rank: 1,
        vehicleId: 'CAR_102',
        elapsedSeconds: 110,
        penaltySeconds: 0,
        totalSeconds: 110,
        checkpointsCompleted: 3,
      },
      {
        rank: 2,
        vehicleId: 'CAR_101',
        elapsedSeconds: 100,
        penaltySeconds: 20,
        totalSeconds: 120,
        checkpointsCompleted: 3,
      },
    ]);
  });

  it('writes and ranks provisional progress before a finish', async () => {
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );
    const ranking = await service.processPoint(
      'CAR_102',
      2_000,
      start.latitude,
      start.longitude,
    );
    await service.processPoint(
      'CAR_102',
      3_000,
      midpoint.latitude,
      midpoint.longitude,
    );

    expect(await service.getLeaderboard()).toEqual([
      expect.objectContaining({
        rank: 1,
        vehicleId: 'CAR_102',
        checkpointsCompleted: 2,
      }),
      expect.objectContaining({
        rank: 2,
        vehicleId: 'CAR_101',
        checkpointsCompleted: 1,
      }),
    ]);
    expect(ranking?.[0]).toMatchObject({
      vehicleId: 'CAR_101',
      checkpointsCompleted: 1,
    });
  });

  it('detects a checkpoint crossed between two points outside its radius', async () => {
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );
    await service.processPoint(
      'CAR_101',
      2_000,
      midpoint.latitude - 0.002,
      midpoint.longitude - 0.002,
    );

    const ranking = await service.processPoint(
      'CAR_101',
      3_000,
      midpoint.latitude + 0.002,
      midpoint.longitude + 0.002,
    );

    expect(ranking?.[0]).toMatchObject({
      vehicleId: 'CAR_101',
      checkpointsCompleted: 2,
    });
  });

  it('ignores out-of-order and duplicate checkpoint packets after a finish', async () => {
    await finishRace('CAR_101', 1_000, 101_000);
    const before = await service.getLeaderboard();

    await service.processPoint('CAR_101', 100_999, start.latitude, start.longitude);
    await service.processPoint('CAR_101', 101_000, finish.latitude, finish.longitude);

    expect(await service.getLeaderboard()).toEqual(before);
  });

  it('waits for checkpoints in order across a skipped point', async () => {
    await service.processPoint('CAR_101', 1_000, start.latitude, start.longitude);
    const midpointCrossed = await service.processPoint(
      'CAR_101',
      2_000,
      finish.latitude,
      finish.longitude,
    );
    expect(midpointCrossed?.[0].checkpointsCompleted).toBe(2);
    const ranking = await service.processPoint(
      'CAR_101',
      3_000,
      finish.latitude,
      finish.longitude,
    );

    expect(ranking?.[0].vehicleId).toBe('CAR_101');
    expect(ranking?.[0].checkpointsCompleted).toBe(3);
  });
});
