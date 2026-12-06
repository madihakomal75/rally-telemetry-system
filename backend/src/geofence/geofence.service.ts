// backend/src/geofence/geofence.service.ts
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { performance } from 'node:perf_hooks';
import { TrackGeometryService } from '../tracks/track-geometry.service';
import { TrackImportResetService } from '../tracks/track-import-reset.service';

@Injectable()
export class GeofenceService {
  private readonly logger = new Logger(GeofenceService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly trackGeometryService: TrackGeometryService,
    private readonly trackImportResetService: TrackImportResetService,
  ) {}

  /**
   * Imports a real-world FeatureCollection GeoJSON (even with 3D [lon, lat, ele] coords)
   * Strips Z-axis using ST_Force2D and generates a metric corridor buffer.
   */
  async importTrackFromGeoJSON(geoJson: any) {
    // 1. FeatureCollection mein se pehla LineString feature dhundein
    const lineFeature = geoJson.features?.find(
      (f: any) => f.geometry?.type === 'LineString',
    );

    if (!lineFeature) {
      throw new Error('Invalid GeoJSON: No LineString track found.');
    }

    const trackName =
      lineFeature.properties?.name || 'Imported Wikiloc Rally Stage';
    // Fallback to 50 meters if corridor_width_meters is missing
    const corridorWidth =
      lineFeature.properties?.corridor_width_meters === undefined
        ? 50
        : Number(lineFeature.properties.corridor_width_meters);
    if (!Number.isFinite(corridorWidth) || corridorWidth <= 0) {
      throw new Error(
        'corridor_width_meters must be finite and greater than 0',
      );
    }

    const geometryString = JSON.stringify(lineFeature.geometry);

    const query = `
      WITH track_geometry AS (
        SELECT ST_Force2D(ST_SetSRID(ST_GeomFromGeoJSON($2), 4326)) AS centerline
      ),
      buffered AS (
        SELECT
          centerline,
          ST_Buffer(centerline::geography, $3)::geometry AS geofence_polygon
        FROM track_geometry
      ),
      projected AS (
        SELECT
          centerline,
          geofence_polygon,
          ST_Centroid(geofence_polygon) AS centroid
        FROM buffered
      ),
      metric AS (
        SELECT
          centerline,
          geofence_polygon,
          (CASE WHEN ST_Y(centroid) < 0 THEN 32700 ELSE 32600 END)
            + LEAST(
                60,
                GREATEST(
                  1,
                  FLOOR((ST_X(centroid) + 180) / 6)::integer + 1
                )
              ) AS utm_srid
        FROM projected
      )
      INSERT INTO tracks (
        name,
        centerline,
        geofence_polygon,
        geofence_polygon_simplified
      )
      SELECT
        $1,
        centerline,
        geofence_polygon,
        ST_Transform(
          ST_SimplifyPreserveTopology(
            ST_Transform(geofence_polygon, utm_srid),
            1.0
          ),
          4326
        )
      FROM metric
      RETURNING id, name;
    `;

    const result = await this.dataSource.query(query, [
      trackName,
      geometryString,
      corridorWidth,
    ]);
    if (!result[0]) {
      throw new Error('Track import did not insert a track');
    }
    await this.trackImportResetService.flushLeaderboardState();
    return result[0];
  }

  async isVehicleOnTrack(
    trackId: number,
    lat: number,
    lon: number,
  ): Promise<boolean> {
    const query = `
      SELECT ST_Contains(
        geofence_polygon_simplified,
        ST_SetSRID(ST_MakePoint($1, $2), 4326)
      ) AS is_inside
      FROM tracks
      WHERE id = $3;
    `;
    const startedAt = performance.now();
    let result: Array<{ is_inside: boolean }>;
    try {
      result = await this.dataSource.query<Array<{ is_inside: boolean }>>(
        query,
        [lon, lat, trackId],
      );
    } finally {
      this.logger.debug(
        `Geofence DB round-trip (ST_Contains, track ${trackId}): ${(performance.now() - startedAt).toFixed(2)} ms`,
      );
    }
    if (!result || result.length === 0) {
      throw new NotFoundException(`Track ${trackId} was not found`);
    }
    return result[0].is_inside;
  }

  async getTrackGeofenceGeoJSON(trackId: number) {
    return this.trackGeometryService.getTrackRoute(trackId);
  }
}
