import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from load_track_to_db import (
    DEFAULT_TRACK,
    get_track_feature,
    import_track,
    parse_args,
)


class FakeCursor:
    def __init__(self):
        self.calls = []

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def execute(self, query, parameters=None):
        self.calls.append((query, parameters))

    def fetchone(self):
        return 1, "Test route"


class FakeConnection:
    def __init__(self):
        self.fake_cursor = FakeCursor()
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def cursor(self):
        return self.fake_cursor

    def close(self):
        self.closed = True


class FakeRedis:
    def __init__(self):
        self.deleted = []
        self.published = []
        self.closed = False

    def ping(self):
        return True

    def scan_iter(self, match, count):
        self.scan_options = (match, count)
        return iter(["leaderboard:track:1", "leaderboard:track:1:results"])

    def delete(self, *keys):
        self.deleted.extend(keys)
        return len(keys)

    def publish(self, channel, message):
        self.published.append((channel, message))
        return 1

    def close(self):
        self.closed = True


class TestTrackImport(unittest.TestCase):
    def test_import_default_is_hub_route_and_old_route_is_selectable(self):
        with patch.object(sys, "argv", ["load_track_to_db.py"]):
            self.assertEqual(parse_args().track, DEFAULT_TRACK)
        with patch.object(
            sys,
            "argv",
            [
                "load_track_to_db.py",
                "--track",
                "tracks/rally_stage.geojson",
            ],
        ):
            self.assertEqual(
                parse_args().track,
                Path("tracks/rally_stage.geojson"),
            )

    def test_feature_parser_requires_one_linestring_and_defaults_width(self):
        content = {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "properties": {"name": "Test route"},
                    "geometry": {
                        "type": "LineString",
                        "coordinates": [[66.8, 25.0], [66.9, 25.1]],
                    },
                }
            ],
        }
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "route.geojson"
            path.write_text(json.dumps(content), encoding="utf-8")

            geometry, name, width = get_track_feature(path)

        self.assertEqual(geometry["type"], "LineString")
        self.assertEqual(name, "Test route")
        self.assertEqual(width, 50)

    def test_import_builds_both_corridors_flushes_keys_and_publishes_reset(self):
        content = {
            "type": "FeatureCollection",
            "features": [
                {
                    "type": "Feature",
                    "properties": {
                        "name": "Test route",
                        "corridor_width_meters": 75,
                    },
                    "geometry": {
                        "type": "LineString",
                        "coordinates": [[66.8, 25.0], [66.9, 25.1]],
                    },
                }
            ],
        }
        connection = FakeConnection()
        redis_client = FakeRedis()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "route.geojson"
            path.write_text(json.dumps(content), encoding="utf-8")
            output = io.StringIO()
            with (
                patch("load_track_to_db.load_backend_env"),
                patch.dict(
                    os.environ,
                    {
                        "DB_PASSWORD": "not-printed",
                        "REDIS_URL": "redis://localhost:6379",
                    },
                    clear=True,
                ),
                patch(
                    "load_track_to_db.psycopg2.connect",
                    return_value=connection,
                ),
                patch(
                    "load_track_to_db.redis.Redis.from_url",
                    return_value=redis_client,
                ),
                redirect_stdout(output),
            ):
                self.assertEqual(
                    import_track(path),
                    (1, "Test route"),
                )

        insert_sql, insert_parameters = next(
            call
            for call in connection.fake_cursor.calls
            if "INSERT INTO tracks" in call[0]
        )
        self.assertIn("geofence_polygon_simplified", insert_sql)
        self.assertIn("ST_Buffer(centerline::geography, %s)", insert_sql)
        self.assertIn("ST_SimplifyPreserveTopology", insert_sql)
        self.assertIn("ST_Transform(geofence_polygon, utm_srid)", insert_sql)
        self.assertEqual(insert_parameters[1:], (75.0, "Test route"))
        self.assertEqual(
            redis_client.scan_options,
            ("leaderboard:*", 100),
        )
        self.assertCountEqual(
            redis_client.deleted,
            ["leaderboard:track:1", "leaderboard:track:1:results"],
        )
        self.assertEqual(
            redis_client.published,
            [("track:imported", "1")],
        )
        self.assertTrue(connection.closed)
        self.assertTrue(redis_client.closed)
        self.assertNotIn("not-printed", output.getvalue())


if __name__ == "__main__":
    unittest.main()
