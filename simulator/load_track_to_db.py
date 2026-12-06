import argparse
import json
import math
import os
from pathlib import Path

import psycopg2
import redis

DEFAULT_TRACK = (
    Path(__file__).resolve().parent / "tracks" / "hub_rally_15km.geojson"
)
TRACK_IMPORT_CHANNEL = "track:imported"


def load_backend_env() -> None:
    env_path = Path(__file__).resolve().parent.parent / "backend" / ".env"
    if not env_path.exists():
        return
    for raw_line in env_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip("\"'"))


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Import a GeoJSON centerline and its 50 m geofence corridor."
    )
    parser.add_argument(
        "--track",
        type=Path,
        default=DEFAULT_TRACK,
        help="GeoJSON route (default: simulator/tracks/hub_rally_15km.geojson)",
    )
    return parser.parse_args()


def get_track_feature(track_path: Path) -> tuple[dict, str, float]:
    with track_path.open("r", encoding="utf-8") as track_file:
        geojson = json.load(track_file)

    features = (
        geojson.get("features", [])
        if geojson.get("type") == "FeatureCollection"
        else [geojson]
    )
    line_features = [
        feature
        for feature in features
        if (feature.get("geometry") or {}).get("type") == "LineString"
    ]
    if len(line_features) != 1:
        raise ValueError(
            "Track GeoJSON must contain exactly one LineString feature"
        )

    feature = line_features[0]
    name = feature.get("properties", {}).get(
        "name", "Imported rally stage"
    )
    width_value = feature.get("properties", {}).get(
        "corridor_width_meters", 50
    )
    corridor_width = float(width_value)
    if not math.isfinite(corridor_width) or corridor_width <= 0:
        raise ValueError(
            "corridor_width_meters must be finite and greater than 0"
        )
    return feature["geometry"], name, corridor_width


def import_track(track_path: Path) -> tuple[int, str]:
    load_backend_env()
    password = os.getenv("DB_PASSWORD")
    if not password:
        raise RuntimeError("DB_PASSWORD environment variable is required")

    geometry, track_name, corridor_width = get_track_feature(track_path)
    geometry_json = json.dumps(geometry, separators=(",", ":"))
    redis_client = redis.Redis.from_url(
        os.getenv("REDIS_URL", "redis://localhost:6379"),
        decode_responses=True,
    )
    try:
        redis_client.ping()
        connection = psycopg2.connect(
            host=os.getenv("DB_HOST", "localhost"),
            port=int(os.getenv("DB_PORT", "5432")),
            dbname=os.getenv("DB_NAME", "rally_telemetry"),
            user=os.getenv("DB_USER", "postgres"),
            password=password,
        )
        try:
            with connection:
                with connection.cursor() as cursor:
                    cursor.execute("CREATE EXTENSION IF NOT EXISTS postgis")
                    cursor.execute(
                        """
                        CREATE TABLE IF NOT EXISTS tracks (
                            id SERIAL PRIMARY KEY,
                            name VARCHAR(100) NOT NULL,
                            centerline geometry(LineString, 4326),
                            geofence_polygon geometry(Polygon, 4326)
                        )
                        """
                    )
                    cursor.execute(
                        """
                        ALTER TABLE tracks
                        ADD COLUMN IF NOT EXISTS geofence_polygon_simplified
                        geometry(Geometry, 4326)
                        """
                    )
                    cursor.execute("TRUNCATE TABLE tracks RESTART IDENTITY")
                    cursor.execute(
                        """
                        WITH track_geometry AS (
                          SELECT ST_Force2D(
                            ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326)
                          ) AS centerline
                        ),
                        buffered AS (
                          SELECT
                            centerline,
                            ST_Buffer(centerline::geography, %s)::geometry
                              AS geofence_polygon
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
                          %s,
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
                        RETURNING id, name
                        """,
                        (geometry_json, corridor_width, track_name),
                    )
                    inserted = cursor.fetchone()
                    if inserted is None:
                        raise RuntimeError("Track import did not insert a track")
            track_id, imported_name = inserted
        finally:
            connection.close()

        deleted_count = 0
        key_batch = []
        for key in redis_client.scan_iter(match="leaderboard:*", count=100):
            key_batch.append(key)
            if len(key_batch) == 100:
                deleted_count += redis_client.delete(*key_batch)
                key_batch.clear()
        if key_batch:
            deleted_count += redis_client.delete(*key_batch)
        redis_client.publish(TRACK_IMPORT_CHANNEL, str(track_id))
    finally:
        redis_client.close()

    print(
        f"Imported track ID={track_id}, name={imported_name}; "
        f"flushed {deleted_count} leaderboard keys"
    )
    return track_id, imported_name


def main() -> None:
    args = parse_args()
    if not args.track.is_file():
        raise FileNotFoundError(f"Track GeoJSON not found: {args.track}")
    import_track(args.track)


if __name__ == "__main__":
    main()
