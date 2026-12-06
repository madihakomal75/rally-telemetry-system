import {
  Inject,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import { PenaltyService } from '../telemetry/penalty.service';
import {
  TrackCheckpoint,
  TrackGeometryService,
} from '../tracks/track-geometry.service';
import { TRACK_IMPORT_CHANNEL } from '../tracks/track-import-reset.service';

const TRACK_ID = 1;
const CHECKPOINT_RADIUS_METERS = 50;
const DEFAULT_MAX_SPEED_MPS = 40;
const MAX_SPEED_TOLERANCE_FACTOR = 1.5;
const LEADERBOARD_KEY = `leaderboard:track:${TRACK_ID}`;
const LEADERBOARD_RESULTS_KEY = `${LEADERBOARD_KEY}:results`;

interface RaceState {
  lastProcessedTimestamp: number;
  nextCheckpointIndex: number;
  previousProgressM: number | null;
  previousProgressTimestamp: number | null;
  startedAt: number | null;
  finished: boolean;
}

export interface LeaderboardEntry {
  rank: number;
  vehicleId: string;
  elapsedSeconds: number;
  penaltySeconds: number;
  totalSeconds: number;
  checkpointsCompleted: number;
}

@Injectable()
export class LeaderboardService implements OnModuleInit, OnModuleDestroy {
  private readonly races = new Map<string, RaceState>();
  private readonly processingQueues = new Map<string, Promise<void>>();
  private checkpointsPromise?: Promise<TrackCheckpoint[]>;
  private readonly maxSpeedMps: number;
  private readonly importSubscriber: Redis;
  private stateGeneration = 0;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly trackGeometryService: TrackGeometryService,
    private readonly penaltyService: PenaltyService,
  ) {
    this.maxSpeedMps = Number(
      process.env.MAX_SPEED_MPS ?? DEFAULT_MAX_SPEED_MPS,
    );
    if (!Number.isFinite(this.maxSpeedMps) || this.maxSpeedMps <= 0) {
      throw new Error('MAX_SPEED_MPS must be finite and greater than 0');
    }
    this.importSubscriber = this.redis.duplicate();
  }

  async onModuleInit(): Promise<void> {
    this.importSubscriber.on('message', (channel: string) => {
      if (channel === TRACK_IMPORT_CHANNEL) this.resetRaceState();
    });
    await this.importSubscriber.subscribe(TRACK_IMPORT_CHANNEL);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.importSubscriber.status !== 'end') {
      await this.importSubscriber.quit();
    }
  }

  private resetRaceState(): void {
    this.stateGeneration += 1;
    this.races.clear();
    this.processingQueues.clear();
    this.checkpointsPromise = undefined;
  }

  async processPoint(
    vehicleId: string,
    timestamp: number,
    latitude: number,
    longitude: number,
  ): Promise<LeaderboardEntry[] | null> {
    const generation = this.stateGeneration;
    const previous = this.processingQueues.get(vehicleId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.processingQueues.set(vehicleId, tail);

    return previous
      .then(() =>
        this.processPointInOrder(
          vehicleId,
          timestamp,
          latitude,
          longitude,
          generation,
        ),
      )
      .finally(() => {
        release();
        if (this.processingQueues.get(vehicleId) === tail) {
          this.processingQueues.delete(vehicleId);
        }
      });
  }

  private async processPointInOrder(
    vehicleId: string,
    timestamp: number,
    latitude: number,
    longitude: number,
    generation: number,
  ): Promise<LeaderboardEntry[] | null> {
    if (generation !== this.stateGeneration) return null;
    let race = this.races.get(vehicleId);
    if (!race) {
      race = {
        lastProcessedTimestamp: Number.NEGATIVE_INFINITY,
        nextCheckpointIndex: 0,
        previousProgressM: null,
        previousProgressTimestamp: null,
        startedAt: null,
        finished: false,
      };
      this.races.set(vehicleId, race);
    }

    if (timestamp <= race.lastProcessedTimestamp || race.finished) return null;
    race.lastProcessedTimestamp = timestamp;

    const [checkpoints, currentProgressM] = await Promise.all([
      this.getCheckpoints(),
      this.getProgressMeters(latitude, longitude),
    ]);
    if (generation !== this.stateGeneration) return null;
    const nextCheckpoint = checkpoints[race.nextCheckpointIndex];
    if (!nextCheckpoint) return null;

    const previousProgressM = race.previousProgressM;
    const progressDeltaM =
      previousProgressM === null ? null : currentProgressM - previousProgressM;
    const progressDeltaSeconds =
      race.previousProgressTimestamp === null
        ? null
        : (timestamp - race.previousProgressTimestamp) / 1000;
    const maximumProgressJumpM =
      progressDeltaSeconds === null
        ? 0
        : progressDeltaSeconds * this.maxSpeedMps * MAX_SPEED_TOLERANCE_FACTOR;
    const progressJumpIsSane =
      previousProgressM === null ||
      (progressDeltaSeconds !== null &&
        progressDeltaSeconds > 0 &&
        progressDeltaM !== null &&
        progressDeltaM >= 0 &&
        progressDeltaM <= maximumProgressJumpM);
    const withinRadius = this.pointIsWithinCheckpointRadius(
      { latitude, longitude },
      nextCheckpoint,
    );

    if (!progressJumpIsSane && !withinRadius) return null;
    race.previousProgressM = currentProgressM;
    race.previousProgressTimestamp = timestamp;
    let lastCrossedCheckpointIndex = withinRadius
      ? race.nextCheckpointIndex
      : race.nextCheckpointIndex - 1;
    if (previousProgressM !== null && progressJumpIsSane) {
      for (
        let index = race.nextCheckpointIndex;
        index < checkpoints.length;
        index += 1
      ) {
        const checkpointProgress = checkpoints[index].progress_m;
        if (
          previousProgressM < checkpointProgress &&
          checkpointProgress <= currentProgressM
        ) {
          lastCrossedCheckpointIndex = index;
        } else if (checkpointProgress > currentProgressM) {
          break;
        }
      }
    }
    if (lastCrossedCheckpointIndex < race.nextCheckpointIndex) return null;

    if (race.nextCheckpointIndex === 0) {
      race.startedAt = timestamp;
    } else if (race.startedAt === null) {
      throw new Error(`Race start time missing for ${vehicleId}`);
    }

    const checkpointsCompleted = lastCrossedCheckpointIndex + 1;
    const elapsedSeconds = (timestamp - race.startedAt) / 1000;
    const penaltySeconds = this.penaltyService.getTotalPenaltySecondsAt(
      vehicleId,
      timestamp,
    );
    const result: Omit<LeaderboardEntry, 'rank'> = {
      vehicleId,
      elapsedSeconds,
      penaltySeconds,
      totalSeconds: elapsedSeconds + penaltySeconds,
      checkpointsCompleted,
    };

    if (generation !== this.stateGeneration) return null;
    await this.redis.hset(
      LEADERBOARD_RESULTS_KEY,
      vehicleId,
      JSON.stringify(result),
    );
    await this.redis.zadd(LEADERBOARD_KEY, checkpointsCompleted, vehicleId);

    const ranking = await this.getLeaderboard();
    if (lastCrossedCheckpointIndex === checkpoints.length - 1) {
      race.finished = true;
    } else {
      race.nextCheckpointIndex = lastCrossedCheckpointIndex + 1;
    }
    return ranking;
  }

  async getLeaderboard(): Promise<LeaderboardEntry[]> {
    const rankedVehicles = await this.redis.zrange(
      LEADERBOARD_KEY,
      0,
      '-1',
      'WITHSCORES',
    );
    const entries: LeaderboardEntry[] = [];

    for (let index = 0; index < rankedVehicles.length; index += 2) {
      const vehicleId = rankedVehicles[index];
      const serialized = await this.redis.hget(
        LEADERBOARD_RESULTS_KEY,
        vehicleId,
      );
      if (serialized === null) {
        throw new Error(`Leaderboard result missing for ${vehicleId}`);
      }

      const result = JSON.parse(serialized) as Omit<LeaderboardEntry, 'rank'>;
      entries.push({ ...result, rank: entries.length + 1 });
    }

    return entries
      .sort(
        (left, right) =>
          right.checkpointsCompleted - left.checkpointsCompleted ||
          left.totalSeconds - right.totalSeconds ||
          left.vehicleId.localeCompare(right.vehicleId),
      )
      .map((entry, index) => ({ ...entry, rank: index + 1 }));
  }

  private getCheckpoints(): Promise<TrackCheckpoint[]> {
    if (!this.checkpointsPromise) {
      this.checkpointsPromise = this.trackGeometryService
        .getCheckpoints(TRACK_ID)
        .then((checkpoints) => {
          if (checkpoints.length < 2) {
            throw new NotFoundException(
              `Track ${TRACK_ID} has no centerline checkpoints`,
            );
          }
          if (
            checkpoints.some(
              ({ latitude, longitude, progress_m }) =>
                !Number.isFinite(latitude) ||
                !Number.isFinite(longitude) ||
                !Number.isFinite(progress_m),
            )
          ) {
            throw new Error(
              `Track ${TRACK_ID} cannot produce virtual stage checkpoints`,
            );
          }
          return checkpoints;
        })
        .catch((error: unknown) => {
          this.checkpointsPromise = undefined;
          throw error;
        });
    }
    return this.checkpointsPromise;
  }

  private async getProgressMeters(
    latitude: number,
    longitude: number,
  ): Promise<number> {
    return this.trackGeometryService.getProgressMeters(
      TRACK_ID,
      latitude,
      longitude,
    );
  }

  private pointIsWithinCheckpointRadius(
    currentPoint: { latitude: number; longitude: number },
    checkpoint: TrackCheckpoint,
  ): boolean {
    const earthRadiusMeters = 6_371_000;
    const radians = (degrees: number) => (degrees * Math.PI) / 180;
    const longitudeScale = Math.cos(radians(checkpoint.latitude));
    const x =
      earthRadiusMeters *
      longitudeScale *
      radians(currentPoint.longitude - checkpoint.longitude);
    const y =
      earthRadiusMeters * radians(currentPoint.latitude - checkpoint.latitude);
    return Math.hypot(x, y) <= CHECKPOINT_RADIUS_METERS;
  }
}
