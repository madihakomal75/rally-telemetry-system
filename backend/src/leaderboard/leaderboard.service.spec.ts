import { Test, TestingModule } from '@nestjs/testing';
import { REDIS_CLIENT } from '../redis/redis.module';
import { PenaltyService } from '../telemetry/penalty.service';
import { TrackGeometryService } from '../tracks/track-geometry.service';
import { LeaderboardService } from './leaderboard.service';

describe('LeaderboardService', () => {
  let service: LeaderboardService;
  let scores: Map<string, number>;
  let results: Map<string, string>;
  let getPenaltySeconds: jest.Mock;
  let trackGeometryService: {
    getCheckpoints: jest.Mock;
    getProgressMeters: jest.Mock;
  };
  let importSubscriber: {
    on: jest.Mock;
    subscribe: jest.Mock;
    quit: jest.Mock;
    status: string;
  };
  let onImportMessage: (channel: string) => void = () => undefined;
  let progressByPosition: Map<string, number>;
  let originalMaxSpeedMps: string | undefined;

  const start = {
    checkpoint_id: 'START',
    sequence: 0,
    longitude: 67,
    latitude: 24,
    progress_m: 0,
  };
  const midpoint = {
    checkpoint_id: 'MIDPOINT',
    sequence: 1,
    longitude: 67.1,
    latitude: 24.1,
    progress_m: 3000,
  };
  const finish = {
    checkpoint_id: 'FINISH',
    sequence: 2,
    longitude: 67.2,
    latitude: 24.2,
    progress_m: 6000,
  };
  const positionKey = (latitude: number, longitude: number) =>
    `${latitude},${longitude}`;
  const pointWithProgress = (
    progressM: number,
    latitude: number,
    longitude: number,
  ) => {
    progressByPosition.set(positionKey(latitude, longitude), progressM);
    return { latitude, longitude };
  };

  beforeEach(async () => {
    originalMaxSpeedMps = process.env.MAX_SPEED_MPS;
    process.env.MAX_SPEED_MPS = '40';
    scores = new Map();
    results = new Map();
    progressByPosition = new Map([
      [positionKey(start.latitude, start.longitude), start.progress_m],
      [positionKey(midpoint.latitude, midpoint.longitude), midpoint.progress_m],
      [positionKey(finish.latitude, finish.longitude), finish.progress_m],
    ]);
    getPenaltySeconds = jest.fn().mockReturnValue(0);
    trackGeometryService = {
      getCheckpoints: jest.fn().mockResolvedValue([start, midpoint, finish]),
      getProgressMeters: jest.fn(
        (_trackId: number, latitude: number, longitude: number) =>
          Promise.resolve(
            progressByPosition.get(positionKey(latitude, longitude)),
          ),
      ),
    };
    importSubscriber = {
      on: jest.fn((event: string, listener: (channel: string) => void) => {
        if (event === 'message') onImportMessage = listener;
      }),
      subscribe: jest.fn().mockResolvedValue(1),
      quit: jest.fn().mockResolvedValue('OK'),
      status: 'ready',
    };

    const redis = {
      hset: jest.fn(async (_key: string, vehicleId: string, value: string) => {
        results.set(vehicleId, value);
        return 1;
      }),
      zadd: jest.fn(async (_key: string, score: number, vehicleId: string) => {
        scores.set(vehicleId, score);
        return 1;
      }),
      zrange: jest.fn(async () =>
        [...scores.entries()]
          .sort(([vehicleA, scoreA], [vehicleB, scoreB]) =>
            scoreA === scoreB
              ? vehicleA.localeCompare(vehicleB)
              : scoreA - scoreB,
          )
          .flatMap(([vehicleId, score]) => [vehicleId, String(score)]),
      ),
      hget: jest.fn(
        async (_key: string, vehicleId: string) =>
          results.get(vehicleId) ?? null,
      ),
      duplicate: jest.fn(() => importSubscriber),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LeaderboardService,
        { provide: REDIS_CLIENT, useValue: redis },
        { provide: TrackGeometryService, useValue: trackGeometryService },
        {
          provide: PenaltyService,
          useValue: { getTotalPenaltySecondsAt: getPenaltySeconds },
        },
      ],
    }).compile();

    service = module.get<LeaderboardService>(LeaderboardService);
  });

  afterEach(() => {
    if (originalMaxSpeedMps === undefined) {
      delete process.env.MAX_SPEED_MPS;
    } else {
      process.env.MAX_SPEED_MPS = originalMaxSpeedMps;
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

  it('gets route-derived checkpoints from the shared geometry service', async () => {
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );

    expect(trackGeometryService.getCheckpoints).toHaveBeenCalledWith(1);
  });

  it('clears cached race state after a track import notification', async () => {
    await service.onModuleInit();
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );
    onImportMessage('track:imported');

    const ranking = await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );

    expect(ranking?.[0].checkpointsCompleted).toBe(1);
    expect(importSubscriber.subscribe).toHaveBeenCalledWith('track:imported');
  });

  it('projects telemetry through the shared metric route geometry', async () => {
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );

    expect(trackGeometryService.getProgressMeters).toHaveBeenCalledWith(
      1,
      start.latitude,
      start.longitude,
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

  it('crosses a curved-route checkpoint across an 18.5-second packet gap', async () => {
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );
    const early = pointWithProgress(1500, 25, 68);
    await service.processPoint(
      'CAR_101',
      26_000,
      early.latitude,
      early.longitude,
    );
    const before = pointWithProgress(
      2800,
      midpoint.latitude - 0.002,
      midpoint.longitude - 0.002,
    );
    await service.processPoint(
      'CAR_101',
      48_000,
      before.latitude,
      before.longitude,
    );
    const after = pointWithProgress(
      3200,
      midpoint.latitude + 0.002,
      midpoint.longitude - 0.002,
    );
    const ranking = await service.processPoint(
      'CAR_101',
      66_500,
      after.latitude,
      after.longitude,
    );

    expect(ranking?.[0]).toMatchObject({
      vehicleId: 'CAR_101',
      checkpointsCompleted: 2,
    });
  });

  it('accepts a midpoint crossing after a 148-second packet gap', async () => {
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );
    const midpointAfterGap = pointWithProgress(3200, 25.1, 68.1);
    const ranking = await service.processPoint(
      'CAR_101',
      149_000,
      midpointAfterGap.latitude,
      midpointAfterGap.longitude,
    );

    expect(ranking?.[0].checkpointsCompleted).toBe(2);
  });

  it('credits multiple checkpoints crossed by one sane packet segment', async () => {
    const checkpoints = [
      { ...start, progress_m: 0 },
      { ...midpoint, checkpoint_id: 'CP1', progress_m: 2000 },
      { ...midpoint, checkpoint_id: 'CP2', sequence: 2, progress_m: 4000 },
      { ...finish, sequence: 3, progress_m: 6000 },
    ];
    trackGeometryService.getCheckpoints.mockResolvedValue(checkpoints);
    progressByPosition.set(positionKey(start.latitude, start.longitude), 0);
    const afterTwoCheckpoints = pointWithProgress(4500, 24.5, 67.5);

    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );
    const ranking = await service.processPoint(
      'CAR_101',
      76_000,
      afterTwoCheckpoints.latitude,
      afterTwoCheckpoints.longitude,
    );

    expect(ranking?.[0]).toMatchObject({
      vehicleId: 'CAR_101',
      checkpointsCompleted: 3,
    });
  });

  it('rejects a 3 km progress jump in one second without radius confirmation', async () => {
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );
    const impossibleJump = pointWithProgress(3000, 25.1, 68.1);
    await service.processPoint(
      'CAR_101',
      2_000,
      impossibleJump.latitude,
      impossibleJump.longitude,
    );

    expect(await service.getLeaderboard()).toEqual([
      expect.objectContaining({
        vehicleId: 'CAR_101',
        checkpointsCompleted: 1,
      }),
    ]);
  });

  it('ignores stale packets and does not count a midpoint crossing twice', async () => {
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );
    const intermediate = pointWithProgress(1500, 25, 68);
    await service.processPoint(
      'CAR_101',
      26_000,
      intermediate.latitude,
      intermediate.longitude,
    );
    const before = pointWithProgress(2800, 25, 68);
    await service.processPoint(
      'CAR_101',
      48_000,
      before.latitude,
      before.longitude,
    );
    const after = pointWithProgress(3200, 25.1, 68.1);
    const finishPoint = pointWithProgress(
      6000,
      finish.latitude,
      finish.longitude,
    );
    const [crossed, stale] = await Promise.all([
      service.processPoint('CAR_101', 66_500, after.latitude, after.longitude),
      service.processPoint(
        'CAR_101',
        66_400,
        finishPoint.latitude,
        finishPoint.longitude,
      ),
    ]);

    expect(crossed?.[0].checkpointsCompleted).toBe(2);
    expect(stale).toBeNull();
    const beforeDuplicate = await service.getLeaderboard();
    const duplicate = pointWithProgress(3200, 25.2, 68.2);
    await service.processPoint(
      'CAR_101',
      67_000,
      duplicate.latitude,
      duplicate.longitude,
    );
    expect(await service.getLeaderboard()).toEqual(beforeDuplicate);
  });

  it('ignores out-of-order and duplicate checkpoint packets after a finish', async () => {
    await finishRace('CAR_101', 1_000, 101_000);
    const before = await service.getLeaderboard();

    await service.processPoint(
      'CAR_101',
      100_999,
      start.latitude,
      start.longitude,
    );
    await service.processPoint(
      'CAR_101',
      101_000,
      finish.latitude,
      finish.longitude,
    );

    expect(await service.getLeaderboard()).toEqual(before);
  });

  it('uses the radius fallback for an implausible progress jump', async () => {
    await service.processPoint(
      'CAR_101',
      1_000,
      start.latitude,
      start.longitude,
    );
    const before = pointWithProgress(1000, 25, 68);
    await service.processPoint(
      'CAR_101',
      2_000,
      before.latitude,
      before.longitude,
    );
    const midpointCrossed = await service.processPoint(
      'CAR_101',
      3_000,
      midpoint.latitude,
      midpoint.longitude,
    );
    expect(midpointCrossed?.[0].checkpointsCompleted).toBe(2);
    const ranking = await service.processPoint(
      'CAR_101',
      4_000,
      finish.latitude,
      finish.longitude,
    );

    expect(ranking?.[0].vehicleId).toBe('CAR_101');
    expect(ranking?.[0].checkpointsCompleted).toBe(3);
  });
});
