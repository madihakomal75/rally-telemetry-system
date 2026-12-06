import { Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';

export interface TrackCheckpoint {
  checkpoint_id: string;
  sequence: number;
  longitude: number;
  latitude: number;
  progress_m: number;
}

export interface TrackRouteDefinition {
  id: number;
  name: string;
  centerline: Record<string, unknown>;
  corridor: Record<string, unknown> | null;
  boundary: Record<string, unknown> | null;
  route_length_m: number;
  stage_length_m: number;
  checkpoints: TrackCheckpoint[];
}

interface TrackStageRow {
  id: number;
  name: string;
  centerline: Record<string, unknown>;
  corridor: Record<string, unknown> | null;
  boundary: Record<string, unknown> | null;
  route_length_m: number | string;
  stage_length_m: number | string;
  utm_srid: number;
}

interface CheckpointRow {
  checkpoint_id: string;
  sequence: number;
  longitude: number | string;
  latitude: number | string;
  progress_m: number | string;
}

interface ProgressRow {
  progress_m: number | string;
}

interface CheckpointDistance {
  checkpoint_id: string;
  sequence: number;
  progress_m: number;
}

const TRACK_STAGE_CTES = `
  WITH track_source AS (
    SELECT
      track.id,
      track.name,
      track.centerline,
      track.geofence_polygon,
      track.geofence_polygon_simplified,
      (CASE WHEN ST_Y(ST_Centroid(track.centerline)) < 0 THEN 32700 ELSE 32600 END)
        + LEAST(
            60,
            GREATEST(
              1,
              FLOOR((ST_X(ST_Centroid(track.centerline)) + 180) / 6)::integer + 1
            )
          ) AS utm_srid
    FROM tracks AS track
    WHERE track.id = $1 AND track.centerline IS NOT NULL
  ),
  metric_track AS (
    SELECT
      track_source.*,
      ST_Transform(track_source.centerline, track_source.utm_srid)
        AS metric_centerline
    FROM track_source
  ),
  route_lengths AS (
    SELECT
      metric_track.*,
      ST_Length(metric_track.metric_centerline) AS route_length_m
    FROM metric_track
  ),
  stage AS (
    SELECT
      route_lengths.*,
      LEAST(
        COALESCE($2::double precision, route_lengths.route_length_m),
        route_lengths.route_length_m
      ) AS stage_length_m
    FROM route_lengths
    WHERE route_lengths.route_length_m > 0
  ),
  stage_line AS (
    SELECT
      stage.*,
      ST_LineSubstring(
        stage.metric_centerline,
        0,
        stage.stage_length_m / stage.route_length_m
      ) AS metric_stage_centerline
    FROM stage
    WHERE stage.stage_length_m > 0
  )
`;

export function createCheckpointDistances(
  stageLengthM: number,
  spacingM: number,
): CheckpointDistance[] {
  if (!Number.isFinite(stageLengthM) || stageLengthM <= 0) {
    throw new Error('Stage length must be finite and greater than 0');
  }
  if (!Number.isFinite(spacingM) || spacingM <= 0) {
    throw new Error('Checkpoint spacing must be finite and greater than 0');
  }

  const checkpoints: CheckpointDistance[] = [
    { checkpoint_id: 'START', sequence: 0, progress_m: 0 },
  ];
  for (let sequence = 1; sequence * spacingM < stageLengthM; sequence += 1) {
    checkpoints.push({
      checkpoint_id: `CP${sequence}`,
      sequence,
      progress_m: sequence * spacingM,
    });
  }
  checkpoints.push({
    checkpoint_id: 'FINISH',
    sequence: checkpoints.length,
    progress_m: stageLengthM,
  });
  return checkpoints;
}

@Injectable()
export class TrackGeometryService {
  private readonly stageLengthOverrideM: number | null;
  private readonly checkpointSpacingM: number;

  constructor(private readonly dataSource: DataSource) {
    const stageLengthSetting = process.env.STAGE_LENGTH_M;
    this.stageLengthOverrideM =
      stageLengthSetting === undefined || stageLengthSetting.trim() === ''
        ? null
        : Number(stageLengthSetting);
    if (
      this.stageLengthOverrideM !== null &&
      (!Number.isFinite(this.stageLengthOverrideM) ||
        this.stageLengthOverrideM <= 0)
    ) {
      throw new Error('STAGE_LENGTH_M must be finite and greater than 0');
    }

    this.checkpointSpacingM = Number(
      process.env.CHECKPOINT_SPACING_M ?? '5000',
    );
    if (
      !Number.isFinite(this.checkpointSpacingM) ||
      this.checkpointSpacingM <= 0
    ) {
      throw new Error('CHECKPOINT_SPACING_M must be finite and greater than 0');
    }
  }

  async getTrackRoute(trackId: number): Promise<TrackRouteDefinition> {
    const stage = await this.getTrackStage(trackId);
    const distances = createCheckpointDistances(
      stage.stage_length_m,
      this.checkpointSpacingM,
    );
    const checkpoints = await this.getCheckpointCoordinates(trackId, distances);

    return { ...stage, checkpoints };
  }

  async getCheckpoints(trackId: number): Promise<TrackCheckpoint[]> {
    const stage = await this.getTrackStage(trackId);
    const distances = createCheckpointDistances(
      stage.stage_length_m,
      this.checkpointSpacingM,
    );
    return this.getCheckpointCoordinates(trackId, distances);
  }

  async getProgressMeters(
    trackId: number,
    latitude: number,
    longitude: number,
  ): Promise<number> {
    const rows = await this.dataSource.query<ProgressRow[]>(
      `
        ${TRACK_STAGE_CTES}
        SELECT
          ST_LineLocatePoint(
            stage_line.metric_stage_centerline,
            ST_Transform(
              ST_SetSRID(ST_MakePoint($3, $4), 4326),
              stage_line.utm_srid
            )
          ) * stage_line.stage_length_m AS progress_m
        FROM stage_line
      `,
      [trackId, this.stageLengthOverrideM, longitude, latitude],
    );
    const progressM = Number(rows[0]?.progress_m);
    if (!Number.isFinite(progressM) || progressM < 0) {
      throw new Error(`Unable to project telemetry onto track ${trackId}`);
    }
    return progressM;
  }

  private async getTrackStage(
    trackId: number,
  ): Promise<Omit<TrackRouteDefinition, 'checkpoints'>> {
    const rows = await this.dataSource.query<TrackStageRow[]>(
      `
        ${TRACK_STAGE_CTES}
        SELECT
          stage_line.id,
          stage_line.name,
          ST_AsGeoJSON(stage_line.centerline)::json AS centerline,
          ST_AsGeoJSON(stage_line.geofence_polygon)::json AS corridor,
          ST_AsGeoJSON(stage_line.geofence_polygon_simplified)::json AS boundary,
          stage_line.route_length_m,
          stage_line.stage_length_m,
          stage_line.utm_srid
        FROM stage_line
      `,
      [trackId, this.stageLengthOverrideM],
    );
    const row = rows[0];
    if (!row || !row.centerline) {
      throw new NotFoundException(
        `Track ${trackId} has no non-zero centerline`,
      );
    }

    const routeLengthM = Number(row.route_length_m);
    const stageLengthM = Number(row.stage_length_m);
    if (!Number.isFinite(routeLengthM) || !Number.isFinite(stageLengthM)) {
      throw new Error(`Track ${trackId} has invalid metric lengths`);
    }
    return {
      id: row.id,
      name: row.name,
      centerline: row.centerline,
      corridor: row.corridor,
      boundary: row.boundary,
      route_length_m: routeLengthM,
      stage_length_m: stageLengthM,
    };
  }

  private async getCheckpointCoordinates(
    trackId: number,
    distances: CheckpointDistance[],
  ): Promise<TrackCheckpoint[]> {
    const rows = await this.dataSource.query<CheckpointRow[]>(
      `
        ${TRACK_STAGE_CTES},
        checkpoint_distances AS (
          SELECT checkpoint_id, sequence, progress_m
          FROM jsonb_to_recordset($3::jsonb)
            AS checkpoint(checkpoint_id text, sequence integer, progress_m double precision)
        ),
        checkpoint_points AS (
          SELECT
            checkpoint_distances.*,
            ST_Transform(
              ST_LineInterpolatePoint(
                stage_line.metric_stage_centerline,
                checkpoint_distances.progress_m / stage_line.stage_length_m
              ),
              4326
            ) AS point
          FROM stage_line
          CROSS JOIN checkpoint_distances
        )
        SELECT
          checkpoint_id,
          sequence,
          ST_X(point) AS longitude,
          ST_Y(point) AS latitude,
          progress_m
        FROM checkpoint_points
        ORDER BY sequence
      `,
      [trackId, this.stageLengthOverrideM, JSON.stringify(distances)],
    );
    if (rows.length !== distances.length) {
      throw new Error(`Unable to generate checkpoints for track ${trackId}`);
    }
    const checkpoints = rows.map((row) => ({
      checkpoint_id: row.checkpoint_id,
      sequence: Number(row.sequence),
      longitude: Number(row.longitude),
      latitude: Number(row.latitude),
      progress_m: Number(row.progress_m),
    }));
    if (
      checkpoints.some(
        ({ sequence, longitude, latitude, progress_m }) =>
          !Number.isInteger(sequence) ||
          !Number.isFinite(longitude) ||
          !Number.isFinite(latitude) ||
          !Number.isFinite(progress_m),
      )
    ) {
      throw new Error(`Track ${trackId} has invalid checkpoint coordinates`);
    }
    return checkpoints;
  }
}
