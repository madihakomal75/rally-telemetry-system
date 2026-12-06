import asyncio
import csv
import json
import os
import sys
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch

from shapely.geometry import LineString

from collision import CollisionRegistry
from gateway_client import NestJSGatewayClient
from main import (
    SimulationStats,
    interpolate_route_position,
    nearest_gateway_distance_m,
    parse_args,
    place_gateways,
    report_channel_stats,
    reporting_interval_for,
    run_vehicle_simulation,
    should_drive_off_track,
    vehicle_start_offset,
    write_realtime_run_row,
    write_validation_row,
)
from lora_constraints import calculate_airtime
from vehicle import SimulatedVehicle


class TestOffTrackScenario(unittest.TestCase):
    def test_scenario_is_opt_in_and_targets_only_selected_car(self):
        self.assertFalse(should_drive_off_track("normal", "CAR_102", 15, "CAR_102"))
        self.assertFalse(should_drive_off_track("offtrack", "CAR_101", 15, "CAR_102"))
        self.assertTrue(should_drive_off_track("offtrack", "CAR_102", 15, "CAR_102"))

    def test_off_track_window_uses_90_seconds_of_wall_clock(self):
        self.assertFalse(should_drive_off_track("offtrack", "CAR_102", 14.99, "CAR_102"))
        self.assertTrue(should_drive_off_track("offtrack", "CAR_102", 15, "CAR_102"))
        self.assertTrue(should_drive_off_track("offtrack", "CAR_102", 104.99, "CAR_102"))
        self.assertFalse(should_drive_off_track("offtrack", "CAR_102", 105, "CAR_102"))

    def test_scenario_flag_defaults_to_normal_and_can_be_enabled(self):
        with patch.object(sys, "argv", ["main.py"]):
            self.assertEqual(parse_args().scenario, "normal")
        with patch.object(sys, "argv", ["main.py", "--scenario", "offtrack"]):
            self.assertEqual(parse_args().scenario, "offtrack")

    def test_duty_cycle_defaults_to_one_percent_and_zero_disables_it(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(
            sys, "argv", ["main.py"]
        ):
            args = parse_args()
            self.assertEqual(args.duty_cycle, 0.01)
            self.assertIsNone(args.stage_length_m)
            self.assertEqual(
                args.track.name,
                "hub_rally_15km.geojson",
            )
            self.assertEqual(args.stagger_s, 10)
        with patch.object(sys, "argv", ["main.py", "--duty-cycle", "0"]):
            self.assertEqual(parse_args().duty_cycle, 0)
        with patch.object(
            sys,
            "argv",
            ["main.py", "--stage-length-m", "4500", "--stagger-s", "3"],
        ):
            args = parse_args()
            self.assertEqual(args.stage_length_m, 4500)
            self.assertEqual(args.stagger_s, 3)

    def test_existing_route_can_be_selected_explicitly(self):
        explicit_track = Path("tracks/rally_stage.geojson")
        with patch.object(
            sys,
            "argv",
            ["main.py", "--track", str(explicit_track)],
        ):
            args = parse_args()

        self.assertEqual(args.track, explicit_track)

    def test_pdr_cli_defaults_and_gateway_override(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(sys, "argv", ["main.py"]):
            args = parse_args()
        self.assertEqual(args.sf, 12)
        self.assertIsNone(args.drop_rate)
        self.assertIsNone(args.gateway_lat)
        self.assertIsNone(args.gateway_lon)
        self.assertEqual(args.gateway_spacing_km, 5)

        with patch.object(
            sys,
            "argv",
            [
                "main.py",
                "--drop-rate", "0.2",
                "--gateway-lat", "24.9",
                "--gateway-lon", "67.1",
            ],
        ):
            args = parse_args()
        self.assertEqual(args.drop_rate, 0.2)
        self.assertEqual(args.gateway_lat, 24.9)
        self.assertEqual(args.gateway_lon, 67.1)

    def test_vehicle_between_route_gateways_is_within_half_spacing(self):
        line = LineString([(67.0, 24.86), (67.02, 24.86)])
        gateways = place_gateways(line, spacing_km=1)
        halfway_between_gateways = interpolate_route_position(line, 500)

        self.assertGreaterEqual(len(gateways), 2)
        self.assertLessEqual(
            nearest_gateway_distance_m(*halfway_between_gateways, gateways),
            500.1,
        )

    def test_gateway_coordinates_must_be_paired_and_valid(self):
        for cli_args in (
            ["--gateway-lat", "24.9"],
            ["--gateway-lon", "67.1"],
            ["--gateway-lat", "91", "--gateway-lon", "67.1"],
            ["--gateway-lat", "24.9", "--gateway-lon", "181"],
        ):
            with self.subTest(args=cli_args), patch.object(
                sys, "argv", ["main.py", *cli_args]
            ), self.assertRaises(SystemExit):
                parse_args()

    def test_drop_rate_must_be_between_zero_and_one(self):
        with patch.object(sys, "argv", ["main.py", "--drop-rate", "1.1"]):
            with self.assertRaises(SystemExit):
                parse_args()

    def test_stage_length_and_stagger_must_be_valid(self):
        for cli_args in (
            ["--stage-length-m", "0"],
            ["--stage-length-m", "nan"],
            ["--stagger-s", "-1"],
            ["--stagger-s", "inf"],
        ):
            with self.subTest(args=cli_args), patch.object(
                sys, "argv", ["main.py", *cli_args]
            ), self.assertRaises(SystemExit):
                parse_args()


class TestCollisionWiring(unittest.TestCase):
    def test_collision_cli_options_and_defaults(self):
        with patch.object(sys, "argv", ["main.py"]):
            defaults = parse_args()
        self.assertEqual(defaults.collisions, "off")
        self.assertEqual(defaults.access, "random")
        self.assertIsNone(defaults.seed)

        with patch.object(
            sys,
            "argv",
            [
                "main.py",
                "--vehicles", "8",
                "--collisions", "on",
                "--access", "slotted",
                "--seed", "1",
            ],
        ):
            args = parse_args()
        self.assertEqual(args.vehicles, 8)
        self.assertEqual(args.collisions, "on")
        self.assertEqual(args.access, "slotted")
        self.assertEqual(args.seed, 1)

    def test_slotted_vehicle_offset_is_its_reporting_slot_phase(self):
        interval_s = reporting_interval_for(7, 0.01)
        self.assertEqual(
            vehicle_start_offset(2, 5, "slotted", interval_s, 10),
            2 * interval_s / 5,
        )

    def test_collision_precedes_drop_and_sent_outcomes(self):
        registry = CollisionRegistry()
        start = time.monotonic()
        first = registry.register(
            vehicle_id="CAR_101",
            gateway_id=0,
            sf=7,
            start_time=start,
            airtime_s=0.1,
        )
        second = registry.register(
            vehicle_id="CAR_102",
            gateway_id=0,
            sf=7,
            start_time=start + 0.05,
            airtime_s=0.1,
        )
        stats = SimulationStats(generated=2)
        stats.record_outcome("dropped", first)
        stats.record_outcome("sent", second)
        stats.settle_pending(start + 1)

        self.assertEqual(stats.collided, 2)
        self.assertEqual(stats.dropped, 0)
        self.assertEqual(stats.sent, 0)
        stats.assert_all_packets_resolved()

    def test_channel_stats_include_per_vehicle_radio_and_outcome_values(self):
        class FakeVehicle:
            vehicle_id = "CAR_101"

        class FakeGateway:
            is_connected = True
            payload = None

            async def emit_channel_stats(self, payload):
                self.payload = payload
                stop_event.set()
                return True

        async def run_report():
            nonlocal stop_event
            stop_event = asyncio.Event()
            gateway = FakeGateway()
            stats = SimulationStats()
            stats.register_vehicle("CAR_101")
            stats.record_transmission("CAR_101", 0.5, 100.0)
            stats.record_outcome("sent", vehicle_id="CAR_101")
            stats.record_outcome("dropped", vehicle_id="CAR_101")
            await report_channel_stats(
                gateway,
                stats,
                [FakeVehicle()],
                sf=9,
                duty_cycle=0.01,
                access="jitter",
                collisions_enabled=True,
                stop_event=stop_event,
                interval_s=0,
            )
            return gateway.payload

        stop_event = None
        payload = asyncio.run(run_report())
        self.assertEqual(payload["access"], "jitter")
        self.assertTrue(payload["collisionsEnabled"])
        self.assertEqual(
            payload["vehicles"],
            [{
                "vehicleId": "CAR_101",
                "sf": 9,
                "airtimeMs": 500.0,
                "dutyCycle": 0.01,
                "nextTxInS": 0.0,
                "sent": 1,
                "dropped": 1,
                "collided": 0,
                "notSent": 0,
            }],
        )

    def test_gateway_client_emits_channel_stats_only_when_connected(self):
        class FakeSocket:
            emitted = None

            async def emit(self, event, payload):
                self.emitted = (event, payload)

        async def verify():
            client = NestJSGatewayClient()
            socket = FakeSocket()
            client.sio = socket
            payload = {"access": "none", "collisionsEnabled": False, "vehicles": []}

            self.assertFalse(await client.emit_channel_stats(payload))
            client.is_connected = True
            self.assertTrue(await client.emit_channel_stats(payload))
            self.assertEqual(socket.emitted, ("channel:stats", payload))

        asyncio.run(verify())

    def test_pdr_dropped_transmission_is_registered(self):
        class FakeVehicle:
            vehicle_id = "CAR_101"
            distance_traveled_m = 0
            stage_length_m = 0
            update_interval_sec = 1

            def step(self, elapsed_seconds=None):
                return self

            def model_dump(self):
                return {
                    "vehicle_id": self.vehicle_id,
                    "latitude": 24.86,
                    "longitude": 67.0,
                    "altitude": 15,
                    "speed_kmh": 60,
                    "heading": 90,
                    "timestamp": 1,
                }

        class FakeChannel:
            sf = 7

        class RecordingRegistry(CollisionRegistry):
            registrations = 0

            def register(self, **kwargs):
                self.registrations += 1
                return super().register(**kwargs)

        stats = SimulationStats()
        registry = RecordingRegistry()
        with (
            patch("main.calculate_packet_loss_probability", return_value=1.0),
            patch("main.random.random", return_value=0.0),
        ):
            asyncio.run(
                run_vehicle_simulation(
                    FakeVehicle(),
                    FakeChannel(),
                    gateway=None,
                    stats=stats,
                    drop_rate_override=None,
                    min_delay=0,
                    max_delay=0,
                    start_delay=0,
                    off_track_car="CAR_102",
                    scenario="normal",
                    duty_cycle=0.01,
                    gateways=[(24.86, 67.0)],
                    scenario_started_at=0,
                    collision_registry=registry,
                    access="random",
                    reporting_interval_s=reporting_interval_for(7, 0.01),
                )
            )
            asyncio.run(stats.drain_pending())

        self.assertEqual(registry.registrations, 1)
        self.assertEqual(stats.generated, 1)
        self.assertEqual(stats.dropped, 1)
        stats.assert_all_packets_resolved()

    def test_validation_csv_records_new_metadata_columns(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_path = Path(temp_dir) / "validation.csv"
            output_path.write_text("run_id,packets\nold,10\n", encoding="utf-8")
            write_validation_row(5, "random", 2, output_path)
            with output_path.open(newline="", encoding="utf-8-sig") as input_file:
                reader = csv.DictReader(input_file)
                self.assertEqual(
                    reader.fieldnames,
                    ["run_id", "packets", "vehicles", "access", "collided"],
                )
                self.assertEqual(
                    list(reader),
                    [
                        {
                            "run_id": "old",
                            "packets": "10",
                            "vehicles": "3",
                            "access": "none",
                            "collided": "0",
                        },
                        {
                            "run_id": "",
                            "packets": "",
                            "vehicles": "5",
                            "access": "random",
                            "collided": "2",
                        },
                    ],
                )


class TestVehicleStage(unittest.TestCase):
    def test_vehicle_stops_at_stage_finish_without_wrapping(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            track_path = Path(temp_dir) / "short-track.geojson"
            track_path.write_text(
                json.dumps({
                    "type": "Feature",
                    "geometry": {
                        "type": "LineString",
                        "coordinates": [[67.0, 24.86], [67.02, 24.86]],
                    },
                    "properties": {},
                }),
                encoding="utf-8",
            )
            vehicle = SimulatedVehicle(
                "CAR_101",
                str(track_path),
                base_speed_kmh=36,
                stage_length_m=100,
            )

            vehicle.step(elapsed_seconds=20)
            finish_frame = vehicle.step()
            repeated_finish_frame = vehicle.step()

            self.assertEqual(vehicle.distance_traveled_m, 100)
            self.assertEqual(finish_frame.latitude, repeated_finish_frame.latitude)
            self.assertEqual(finish_frame.longitude, repeated_finish_frame.longitude)
            self.assertGreater(finish_frame.longitude, 67.0)


class TestRealtimeRunRows(unittest.TestCase):
    def test_creates_header_and_appends_final_run_counters(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_path = Path(temp_dir) / "realtime_runs.csv"
            stats = SimulationStats(
                generated=15,
                sent=6,
                dropped=2,
                collided=4,
                not_sent=3,
            )

            for _ in range(2):
                write_realtime_run_row(
                    vehicle_count=8,
                    sf=12,
                    duty_cycle=0.01,
                    duration_s=15.5,
                    stage_length_m=4500,
                    access="slotted",
                    collisions_enabled=True,
                    seed=1,
                    gateway_mode="single",
                    stats=stats,
                    output_path=output_path,
                )

            with output_path.open(newline="", encoding="utf-8") as input_file:
                reader = csv.DictReader(input_file)
                rows = list(reader)

            self.assertEqual(
                reader.fieldnames,
                [
                    "timestamp",
                    "vehicles",
                    "sf",
                    "duty_cycle",
                    "duration_s",
                    "stage_length_m",
                    "access",
                    "collisions_enabled",
                    "seed",
                    "gateway_mode",
                    "generated",
                    "sent",
                    "dropped",
                    "collided",
                    "not_sent",
                    "collision_rate",
                ],
            )
            self.assertEqual(len(rows), 2)
            self.assertIsNotNone(datetime.fromisoformat(rows[0]["timestamp"]).tzinfo)
            self.assertEqual(rows[0]["vehicles"], "8")
            self.assertEqual(rows[0]["collisions_enabled"], "True")
            self.assertEqual(rows[0]["gateway_mode"], "single")
            self.assertEqual(rows[0]["generated"], "15")
            self.assertEqual(rows[0]["not_sent"], "3")
            self.assertAlmostEqual(float(rows[0]["collision_rate"]), 1 / 3)

    def test_collision_rate_is_zero_when_there_are_no_resolved_attempts(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_path = Path(temp_dir) / "realtime_runs.csv"
            write_realtime_run_row(
                vehicle_count=1,
                sf=7,
                duty_cycle=0,
                duration_s=1,
                stage_length_m=100,
                access="none",
                collisions_enabled=False,
                seed=None,
                gateway_mode="route",
                stats=SimulationStats(),
                output_path=output_path,
            )

            with output_path.open(newline="", encoding="utf-8") as input_file:
                row = next(csv.DictReader(input_file))

            self.assertEqual(row["collision_rate"], "0")


class TestDutyCycle(unittest.TestCase):
    def test_pdr_dropped_attempt_still_obeys_duty_cycle(self):
        class FakeVehicle:
            vehicle_id = "CAR_102"
            distance_traveled_m = 0
            stage_length_m = 100
            update_interval_sec = 0.01

            def step(self, elapsed_seconds=None):
                return self

            def model_dump(self):
                return {
                    "vehicle_id": self.vehicle_id,
                    "latitude": 24.86,
                    "longitude": 67.0,
                    "altitude": 15,
                    "speed_kmh": 60,
                    "heading": 90,
                    "timestamp": 1,
                }

        class FakeChannel:
            sf = 12

        class StopSimulation(Exception):
            pass

        sleep_delays = []

        async def record_sleep(delay):
            sleep_delays.append(delay)
            if len(sleep_delays) == 2:
                raise StopSimulation

        with (
            patch("main.asyncio.sleep", side_effect=record_sleep),
            patch("main.calculate_packet_loss_probability", return_value=1.0),
            patch("main.random.random", return_value=0.0),
        ):
            with self.assertRaises(StopSimulation):
                asyncio.run(
                    run_vehicle_simulation(
                        FakeVehicle(),
                        FakeChannel(),
                        gateway=None,
                        stats=SimulationStats(),
                        drop_rate_override=None,
                        min_delay=0,
                        max_delay=0,
                        start_delay=0,
                        off_track_car="CAR_102",
                        scenario="normal",
                        duty_cycle=0.01,
                        gateways=[(24.86, 67.0)],
                        scenario_started_at=0,
                    )
                )

        self.assertEqual(len(sleep_delays), 2)
        self.assertEqual(sleep_delays[0], FakeVehicle.update_interval_sec)
        self.assertGreater(
            sleep_delays[1],
            calculate_airtime(21, 12) / 0.01 - 1,
        )


if __name__ == "__main__":
    unittest.main()
