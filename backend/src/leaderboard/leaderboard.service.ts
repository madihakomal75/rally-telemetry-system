import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import Redis from 'ioredis';
import { REDIS_CLIENT } from '../redis/redis.module';
import { PenaltyService } from '../telemetry/penalty.service';

const TRACK_ID = 1;
const CHECKPOINT_RADIUS_METERS = 50;
const LEADERBOARD_KEY = `leaderboard:track:${TRACK_ID}`;
const LEADERBOARD_RESULTS_KEY = `${LEADERBOARD_KEY}:results`;

interface CheckpointRow {
  checkpoint_id: string;
  sequence: number;
  longitude: number;
  latitude: number;
}

interface RaceState {
  lastProcessedTimestamp: number;
  nextCheckpointIndex: number;
  previousPoint: { latitude: number; longitude: number } | null;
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
  private checkpointsPromise?: Promise<CheckpointRow[]>;
  private readonly stageLengthM: number;

  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly dataSource: DataSource,
    private readonly penaltyService: PenaltyService,
  ) {
    this.stageLengthM = Number(process.env.STAGE_LENGTH_M ?? '6000');
    if (!Number.isFinite(this.stageLengthM) || this.stageLengthM <= 0) {
      throw new Error('STAGE_LENGTH_M must be finite and greater than 0');
    }
  }

  async processPoint(
    vehicleId: string,
    timestamp: number,
    latitude: number,
    longitude: number,
  ): Promise<LeaderboardEntry[] | null> {
    const checkpoints = await this.getCheckpoints();
    let race = this.races.get(vehicleId);
    if (!race) {
      race = {
        lastProcessedTimestamp: Number.NEGATIVE_INFINITY,
        nextCheckpointIndex: 0,
        previousPoint: null,
        startedAt: null,
        finished: false,
      };
      this.races.set(vehicleId, race);
    }

    if (timestamp <= race.lastProcessedTimestamp || race.finished) return null;
    race.lastProcessedTimestamp = timestamp;

    const checkpoint = checkpoints[race.nextCheckpointIndex];
    if (
      !checkpoint ||
      !this.segmentPassesCheckpoint(
        race.previousPoint,
        { latitude, longitude },
        checkpoint,
      )
    ) {
      race.previousPoint = { latitude, longitude };
      return null;
    }

    race.previousPoint = { latitude, longitude };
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
      await this.redis.zadd(
        LEADERBOARD_KEY,
        checkpointsCompleted,
        vehicleId,
      );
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
              ) AS latitude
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
              ({ latitude, longitude }) =>
                !Number.isFinite(latitude) || !Number.isFinite(longitude),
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

  private segmentPassesCheckpoint(
    previousPoint: { latitude: number; longitude: number } | null,
    currentPoint: { latitude: number; longitude: number },
    checkpoint: CheckpointRow,
  ): boolean {
    const earthRadiusMeters = 6_371_000;
    const radians = (degrees: number) => (degrees * Math.PI) / 180;
    const longitudeScale = Math.cos(radians(checkpoint.latitude));
    const project = (point: { latitude: number; longitude: number }) => ({
      x:
        earthRadiusMeters *
        longitudeScale *
        radians(point.longitude - checkpoint.longitude),
      y: earthRadiusMeters * radians(point.latitude - checkpoint.latitude),
    });
    const end = project(currentPoint);
    const start = project(previousPoint ?? currentPoint);
    const segmentX = end.x - start.x;
    const segmentY = end.y - start.y;
    const segmentLengthSquared = segmentX ** 2 + segmentY ** 2;
    const projection =
      segmentLengthSquared === 0
        ? 0
        : Math.max(
            0,
            Math.min(
              1,
              -(start.x * segmentX + start.y * segmentY) /
                segmentLengthSquared,
            ),
          );
    const nearestX = start.x + projection * segmentX;
    const nearestY = start.y + projection * segmentY;
    return Math.hypot(nearestX, nearestY) <= CHECKPOINT_RADIUS_METERS;
  }
}
