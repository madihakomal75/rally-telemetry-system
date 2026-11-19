import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import { PenaltyService } from '../telemetry/penalty.service';

const TRACK_ID = 1;
const CHECKPOINT_RADIUS_METERS = 50;
const DEFAULT_MAX_SPEED_MPS = 40;
const MAX_SPEED_TOLERANCE_FACTOR = 1.5;
const LEADERBOARD_KEY = `leaderboard:track:${TRACK_ID}`;
const LEADERBOARD_RESULTS_KEY = `${LEADERBOARD_KEY}:results`;

interface CheckpointRow {
  checkpoint_id: string;
  sequence: number;
  longitude: number;
  latitude: number;
  progress_m: number;
}

interface ProgressRow {
  progress_m: number;
}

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
export class LeaderboardService {
  private readonly races = new Map<string, RaceState>();
  private readonly processingQueues = new Map<string, Promise<void>>();
  private checkpointsPromise?: Promise<CheckpointRow[]>;
  private readonly stageLengthM: number;
  private readonly maxSpeedMps: number;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly dataSource: DataSource,
    private readonly penaltyService: PenaltyService,
  ) {
    this.stageLengthM = Number(process.env.STAGE_LENGTH_M ?? '6000');
    if (!Number.isFinite(this.stageLengthM) || this.stageLengthM <= 0) {
      throw new Error('STAGE_LENGTH_M must be finite and greater than 0');
    }
    this.maxSpeedMps = Number(
      process.env.MAX_SPEED_MPS ?? DEFAULT_MAX_SPEED_MPS,
    );
    if (!Number.isFinite(this.maxSpeedMps) || this.maxSpeedMps <= 0) {
      throw new Error('MAX_SPEED_MPS must be finite and greater than 0');
    }
  }

  async processPoint(
    vehicleId: string,
    timestamp: number,
    latitude: number,
    longitude: number,
  ): Promise<LeaderboardEntry[] | null> {
    const previous = this.processingQueues.get(vehicleId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.processingQueues.set(vehicleId, tail);

    return previous
      .then(() =>
        this.processPointInOrder(vehicleId, timestamp, latitude, longitude),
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
  ): Promise<LeaderboardEntry[] | null> {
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
    const checkpoint = checkpoints[race.nextCheckpointIndex];
    if (!checkpoint) return null;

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
    const crossedByProgress =
      previousProgressM !== null &&
      progressJumpIsSane &&
      previousProgressM < checkpoint.progress_m &&
      checkpoint.progress_m <= currentProgressM;
    const withinRadius = this.pointIsWithinCheckpointRadius(
      { latitude, longitude },
      checkpoint,
    );

    if (!progressJumpIsSane && !withinRadius) return null;
    race.previousProgressM = currentProgressM;
    race.previousProgressTimestamp = timestamp;
    if (!crossedByProgress && !withinRadius) return null;

    const checkpointIndex = race.nextCheckpointIndex;
    if (checkpointIndex === 0) {
      race.startedAt = timestamp;
    } else if (race.startedAt === null) {
      throw new Error(`Race start time missing for ${vehicleId}`);
    }

    const checkpointsCompleted = checkpointIndex + 1;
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

    try {
      await this.redis.hset(
        LEADERBOARD_RESULTS_KEY,
        vehicleId,
        JSON.stringify(result),
      );
      await this.redis.zadd(LEADERBOARD_KEY, checkpointsCompleted, vehicleId);
    } catch (error) {
      throw error;
    }

    const ranking = await this.getLeaderboard();
    if (checkpointIndex === checkpoints.length - 1) {
      race.finished = true;
    } else {
      race.nextCheckpointIndex = checkpointIndex + 1;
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

  private getCheckpoints(): Promise<CheckpointRow[]> {
    if (!this.checkpointsPromise) {
      this.checkpointsPromise = this.dataSource
        .query<CheckpointRow[]>(
          `
            -- Demo stage section, virtual checkpoints, not a real rally stage.
            WITH track_stage AS (
              SELECT
                track.centerline,
                LEAST(
                  $2::double precision,
                  ST_Length(track.centerline::geography, false)
                ) AS stage_length_m,
                LEAST(
                  $2::double precision,
                  ST_Length(track.centerline::geography, false)
                ) / NULLIF(
                  ST_Length(track.centerline::geography, false),
                  0
                ) AS stage_fraction
              FROM tracks AS track
              WHERE track.id = $1 AND track.centerline IS NOT NULL
            )
            SELECT
              checkpoint.checkpoint_id,
              checkpoint.sequence,
              ST_X(
                ST_LineInterpolatePoint(
                  track_stage.centerline,
                  track_stage.stage_fraction * checkpoint.fraction
                )
              ) AS longitude,
              ST_Y(
                ST_LineInterpolatePoint(
                  track_stage.centerline,
                  track_stage.stage_fraction * checkpoint.fraction
                )
              ) AS latitude,
              track_stage.stage_length_m * checkpoint.fraction AS progress_m
            FROM track_stage
            CROSS JOIN (
              VALUES
                ('START', 0, 0.0::double precision),
                ('MIDPOINT', 1, 0.5::double precision),
                ('FINISH', 2, 1.0::double precision)
            ) AS checkpoint(checkpoint_id, sequence, fraction)
            ORDER BY checkpoint.sequence
          `,
          [TRACK_ID, this.stageLengthM],
        )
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
    const rows = await this.dataSource.query<ProgressRow[]>(
      `
        WITH track_stage AS (
          SELECT
            track.centerline,
            LEAST(
              $2::double precision,
              ST_Length(track.centerline::geography, false)
            ) AS stage_length_m,
            LEAST(
              $2::double precision,
              ST_Length(track.centerline::geography, false)
            ) / NULLIF(
              ST_Length(track.centerline::geography, false),
              0
            ) AS stage_fraction
          FROM tracks AS track
          WHERE track.id = $1 AND track.centerline IS NOT NULL
        ),
        stage_line AS (
          SELECT
            ST_LineSubstring(centerline, 0, stage_fraction) AS centerline,
            stage_length_m
          FROM track_stage
        )
        SELECT
          ST_LineLocatePoint(
            stage_line.centerline,
            ST_SetSRID(ST_MakePoint($3, $4), 4326)
          ) * stage_line.stage_length_m AS progress_m
        FROM stage_line
      `,
      [TRACK_ID, this.stageLengthM, longitude, latitude],
    );
    const progressM = Number(rows[0]?.progress_m);
    if (!Number.isFinite(progressM) || progressM < 0) {
      throw new Error(`Unable to project telemetry onto track ${TRACK_ID}`);
    }
    return progressM;
  }

  private pointIsWithinCheckpointRadius(
    currentPoint: { latitude: number; longitude: number },
    checkpoint: CheckpointRow,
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
