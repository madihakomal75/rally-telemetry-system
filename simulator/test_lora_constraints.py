import asyncio
import struct
import unittest
from unittest.mock import AsyncMock, patch
from lora_constraints import (
    LoRaChannelSimulator,
    LoRaPayloadSerializer,
    calculate_airtime,
    calculate_duty_cycle_delay,
    calculate_packet_loss_probability,
    interpolate_pdr,
)

class TestLoRaConstraints(unittest.TestCase):
    def test_airtime_calculation(self):
        # 21-byte payload, BW 125kHz, CR 4/5
        payload_bytes = struct.calcsize(LoRaPayloadSerializer.STRUCT_FORMAT)
        self.assertEqual(payload_bytes, 21)
        at_sf7 = calculate_airtime(payload_bytes, 7) * 1000
        at_sf9 = calculate_airtime(payload_bytes, 9) * 1000
        at_sf12 = calculate_airtime(payload_bytes, 12) * 1000
        
        self.assertAlmostEqual(at_sf7, 56.58, places=1)
        self.assertAlmostEqual(at_sf9, 185.34, places=1)
        self.assertAlmostEqual(at_sf12, 1482.752, places=3)

    def test_pdr_interpolation(self):
        self.assertAlmostEqual(calculate_packet_loss_probability(7, 2300), 0.49)
        self.assertAlmostEqual(calculate_packet_loss_probability(12, 2800), 0.11)

    def test_pdr_assumes_perfect_delivery_below_650m_and_uses_table_at_boundary(self):
        self.assertEqual(interpolate_pdr(7, 649.99), 1.0)
        self.assertEqual(interpolate_pdr(12, 649.99), 1.0)
        self.assertEqual(interpolate_pdr(7, 650), 0.85)

    def test_pdr_is_zero_beyond_last_profile_distance(self):
        self.assertEqual(interpolate_pdr(12, 3400), 0.38)
        self.assertEqual(interpolate_pdr(12, 3400.01), 0.0)

    def test_drop_rate_override_replaces_distance_model(self):
        self.assertEqual(calculate_packet_loss_probability(7, 2300, 0.2), 0.2)

    def test_duty_cycle_gap(self):
        payload_bytes = struct.calcsize(LoRaPayloadSerializer.STRUCT_FORMAT)
        airtime = calculate_airtime(payload_bytes, 12) # ~1.483s
        duty_cycle = 0.01
        min_interval = airtime / duty_cycle
        self.assertAlmostEqual(min_interval, 148.2752, places=4)

    def test_duty_cycle_delay_is_remaining_minimum_interval(self):
        airtime = calculate_airtime(21, 12)
        self.assertAlmostEqual(
            calculate_duty_cycle_delay(airtime, 0.01, 10),
            airtime / 0.01 - 10,
        )
        self.assertEqual(calculate_duty_cycle_delay(airtime, 0, 0), 0)
        self.assertEqual(
            calculate_duty_cycle_delay(airtime, 0.01, airtime / 0.01),
            0,
        )

    def test_channel_latency_is_airtime_plus_jitter_not_duty_gap(self):
        channel = LoRaChannelSimulator(packet_loss_rate=0, jitter_ms=10, sf=9)
        with patch("lora_constraints.asyncio.sleep", new_callable=AsyncMock) as sleep:
            with patch("lora_constraints.random.uniform", return_value=10):
                asyncio.run(channel.transmit(b"telemetry"))

        expected_latency = calculate_airtime(len(b"telemetry"), 9) + 0.01
        sleep.assert_awaited_once_with(expected_latency)

    def test_payload_round_trip(self):
        frame = {
            "vehicle_id": "CAR_101",
            "latitude": 24.8607,
            "longitude": 67.0011,
            "altitude": 15.0,
            "speed_kmh": 80.0,
            "heading": 123.4,
        }

        decoded = LoRaPayloadSerializer.unpack(LoRaPayloadSerializer.pack(frame))

        self.assertEqual(decoded["vehicle_id"], frame["vehicle_id"])
        self.assertEqual(decoded["latitude"], frame["latitude"])
        self.assertAlmostEqual(decoded["longitude"], frame["longitude"], places=5)
        self.assertEqual(decoded["speed_kmh"], frame["speed_kmh"])
        self.assertEqual(decoded["heading"], frame["heading"])

    def test_sf9_channel_transmits_payload(self):
        channel = LoRaChannelSimulator(packet_loss_rate=0, sf=9)

        delivered, payload, metrics = asyncio.run(channel.transmit(b"telemetry"))

        self.assertTrue(delivered)
        self.assertEqual(payload, b"telemetry")
        self.assertGreater(metrics["airtime_delay_ms"], 0)
        self.assertEqual(metrics["payload_bytes"], 9)

if __name__ == '__main__':
    unittest.main()