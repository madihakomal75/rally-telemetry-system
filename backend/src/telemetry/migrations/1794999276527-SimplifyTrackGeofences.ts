import { MigrationInterface, QueryRunner } from 'typeorm';

export class SimplifyTrackGeofences1794999276527 implements MigrationInterface {
  name = 'SimplifyTrackGeofences1794999276527';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE tracks
      ADD COLUMN geofence_polygon_simplified geometry(Geometry, 4326)
    `);

    await queryRunner.query(`
      WITH source AS (
        SELECT
          id,
          geofence_polygon,
          ST_Centroid(geofence_polygon) AS centroid
        FROM tracks
        WHERE geofence_polygon IS NOT NULL
      ),
      projected AS (
        SELECT
          id,
          geofence_polygon,
          (CASE WHEN ST_Y(centroid) < 0 THEN 32700 ELSE 32600 END)
            + LEAST(
                60,
                GREATEST(
                  1,
                  FLOOR((ST_X(centroid) + 180) / 6)::integer + 1
                )
              ) AS utm_srid
        FROM source
      )
      UPDATE tracks AS track
      SET geofence_polygon_simplified = ST_Transform(
        ST_SimplifyPreserveTopology(
          ST_Transform(projected.geofence_polygon, projected.utm_srid),
          1.0
        ),
        4326
      )
      FROM projected
      WHERE track.id = projected.id
    `);

    await queryRunner.query(`
      CREATE INDEX tracks_geofence_polygon_simplified_gist
      ON tracks USING GIST (geofence_polygon_simplified)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      'DROP INDEX IF EXISTS tracks_geofence_polygon_simplified_gist',
    );
    await queryRunner.query(
      'ALTER TABLE tracks DROP COLUMN IF EXISTS geofence_polygon_simplified',
    );
  }
}
