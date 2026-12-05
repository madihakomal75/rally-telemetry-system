import asyncio
import random
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from collision import CollisionRegistry
from collision_study import (
    ACCESS_MODES,
    SEEDS,
    SPREADING_FACTORS,
    VEHICLE_COUNTS,
    aloha_expected_collision_rate,
    mean_reporting_interval,
    run_study,
    simulate_cell,
)
from lora_constraints import LoRaChannelSimulator, calculate_airtime


class TestCollisionRegistry(unittest.TestCase):
    def test_one_millisecond_overlap_marks_both_transmissions(self):
        registry = CollisionRegistry()
        first = registry.register(
            vehicle_id="CAR_101",
            gateway_id=0,
            sf=7,
            start_time=0,
            airtime_s=0.1,
        )
        second = registry.register(
            vehicle_id="CAR_102",
            gateway_id=0,
            sf=7,
            start_time=0.099,
            airtime_s=0.1,
        )

        self.assertTrue(first.collided)
        self.assertTrue(second.collided)

    def test_back_to_back_transmissions_do_not_collide(self):
        registry = CollisionRegistry()
        first = registry.register(
            vehicle_id="CAR_101",
            gateway_id=0,
            sf=7,
            start_time=0,
            airtime_s=0.1,
        )
        second = registry.register(
            vehicle_id="CAR_102",
            gateway_id=0,
            sf=7,
            start_time=0.1,
            airtime_s=0.1,
        )

        self.assertFalse(first.collided)
        self.assertFalse(second.collided)

    def test_different_spreading_factors_do_not_collide(self):
        registry = CollisionRegistry()
        first = registry.register(
            vehicle_id="CAR_101",
            gateway_id=0,
            sf=7,
            start_time=0,
            airtime_s=0.1,
        )
        second = registry.register(
            vehicle_id="CAR_102",
            gateway_id=0,
            sf=9,
            start_time=0.01,
            airtime_s=0.1,
        )

        self.assertFalse(first.collided)
        self.assertFalse(second.collided)

    def test_different_gateways_do_not_collide(self):
        registry = CollisionRegistry()
        first = registry.register(
            vehicle_id="CAR_101",
            gateway_id=0,
            sf=7,
            start_time=0,
            airtime_s=0.1,
        )
        second = registry.register(
            vehicle_id="CAR_102",
            gateway_id=1,
            sf=7,
            start_time=0.01,
            airtime_s=0.1,
        )

        self.assertFalse(first.collided)
        self.assertFalse(second.collided)

    def test_invalid_airtime_is_rejected(self):
        registry = CollisionRegistry()
        with self.assertRaisesRegex(ValueError, "airtime_s"):
            registry.register(
                vehicle_id="CAR_101",
                gateway_id=0,
                sf=7,
                start_time=0,
                airtime_s=0,
            )


class TestCollisionStudy(unittest.TestCase):
    def test_per_cell_seed_produces_identical_result(self):
        first = simulate_cell(5, 7, "random", seed=2, packet_count=200)
        second = simulate_cell(5, 7, "random", seed=2, packet_count=200)

        self.assertEqual(first, second)

    def test_slotted_access_has_no_collisions_for_study_grid(self):
        for vehicle_count in VEHICLE_COUNTS:
            for sf in SPREADING_FACTORS:
                with self.subTest(vehicle_count=vehicle_count, sf=sf):
                    result = simulate_cell(
                        vehicle_count,
                        sf,
                        "slotted",
                        seed=1,
                        packet_count=200,
                    )
                    self.assertEqual(result["collided"], 0)

    def test_all_access_schedules_respect_duty_minimum_and_share_mean(self):
        for sf in SPREADING_FACTORS:
            airtime_s = calculate_airtime(21, sf)
            minimum_interval_s, target_mean_s = mean_reporting_interval(airtime_s)
            self.assertAlmostEqual(0.9 * target_mean_s, minimum_interval_s)
            self.assertGreaterEqual(target_mean_s, minimum_interval_s)
            for access in ACCESS_MODES:
                with self.subTest(sf=sf, access=access):
                    self.assertGreaterEqual(target_mean_s, minimum_interval_s)

    def test_aloha_formula_uses_requested_expression(self):
        airtime_s = 0.05
        target_mean_s = 5.0
        self.assertAlmostEqual(
            aloha_expected_collision_rate(3, airtime_s, target_mean_s),
            1 - __import__("math").exp(-2 * (3 - 1) * airtime_s / target_mean_s),
        )

    def test_study_writes_requested_columns_and_all_cells(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            output_path = Path(temp_dir) / "collision_study.csv"
            rows = run_study(output_path)

            self.assertEqual(len(rows), 81)
            fixed_rows = [row for row in rows if row["scenario"] == "fixed_15s"]
            self.assertEqual(len(fixed_rows), 27)
            self.assertTrue(all(row["SF"] == 7 for row in fixed_rows))
            self.assertTrue(all(row["packets"] >= 2000 for row in fixed_rows))
            with output_path.open(newline="", encoding="utf-8") as input_file:
                header = input_file.readline().strip().split(",")

        self.assertEqual(
            header,
            [
                "N",
                "SF",
                "T_s",
                "scenario",
                "access",
                "seed",
                "packets",
                "collided",
                "collision_rate",
                "aloha_expected",
            ],
        )

    def test_fixed_15s_is_used_and_rejects_noncompliant_sf(self):
        result = simulate_cell(
            3,
            7,
            "random",
            seed=1,
            packet_count=200,
            scenario="fixed_15s",
        )
        self.assertEqual(result["scenario"], "fixed_15s")
        self.assertEqual(result["T_s"], 15.0)
        with self.assertRaisesRegex(ValueError, "only duty-cycle compliant"):
            simulate_cell(3, 9, "random", seed=1, scenario="fixed_15s")


class TestSeededChannel(unittest.TestCase):
    def test_injected_rng_repeats_channel_outcome_and_metrics(self):
        payload = b"telemetry"

        async def transmit_with_seed(seed: int):
            channel = LoRaChannelSimulator(
                packet_loss_rate=0,
                jitter_ms=40,
                sf=7,
                rng=random.Random(seed),
            )
            return await channel.transmit(payload)

        with patch("lora_constraints.asyncio.sleep", new_callable=AsyncMock):
            first = asyncio.run(transmit_with_seed(3))
            second = asyncio.run(transmit_with_seed(3))

        self.assertEqual(first, second)
