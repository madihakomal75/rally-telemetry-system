import math
import random
import struct
import asyncio
from typing import Any, Dict, Optional, Tuple

# Source: Augustin et al. 2016 (Sensors 16(9):1466), Fig. 7 / Table 1 / Eq. 3
# Note: suburban Paris test, conservative baseline.
LORA_PROFILES = {
    7: {
        "sf": 7,
        "bw": 125000,
        "cr": 1, # LoRa coding-rate index for 4/5
        "sensitivity_dbm": -123, # Table 1
        "pdr_table": [(0, 1.0), (650, 0.85), (1400, 0.57), (2300, 0.51), (2800, 0.0), (3400, 0.0)] # Fig. 7 (3400+ assumed 0)
    },
    9: {
        "sf": 9,
        "bw": 125000,
        "cr": 1,
        "sensitivity_dbm": -129, # Table 1
        "pdr_table": [(0, 1.0), (650, 0.97), (1400, 0.97), (2300, 0.90), (2800, 0.05), (3400, 0.0)] # Fig. 7 (3400+ assumed 0)
    },
    12: {
        "sf": 12,
        "bw": 125000,
        "cr": 1,
        "sensitivity_dbm": -136, # Table 1
        "pdr_table": [(0, 1.0), (650, 1.00), (1400, 1.00), (2300, 0.98), (2800, 0.89), (3400, 0.38)] # Fig. 7 (>3400 assumed drops to 0)
    }
}

def calculate_airtime(payload_bytes: int, sf: int, bw: int = 125000, cr: int = 1) -> float:
    """Computes LoRa packet airtime in seconds using Augustin et al. 2016 Eq. (3)."""
    de = 1 if sf >= 11 else 0  # Low data rate optimization
    h = 0                      # Explicit header enabled

    ts = (2 ** sf) / bw        # Symbol duration in seconds
    t_preamble = (8 + 4.25) * ts

    # Num symbols in payload (Eq. 3)
    num = 8 * payload_bytes - 4 * sf + 28 + 16 - 20 * h
    den = 4 * (sf - 2 * de)
    val = math.ceil(max(num, 0) / den) * (cr + 4)
    n_payload = 8 + max(val, 0)

    t_payload = n_payload * ts
    return t_preamble + t_payload

def calculate_duty_cycle_delay(
    airtime_seconds: float,
    duty_cycle: float,
    elapsed_since_last_send: float,
) -> float:
    """Returns the remaining wait needed to satisfy a per-device duty cycle."""
    if not math.isfinite(airtime_seconds) or airtime_seconds < 0:
        raise ValueError("airtime_seconds must be finite and non-negative")
    if not math.isfinite(duty_cycle) or not 0 <= duty_cycle <= 1:
        raise ValueError("duty_cycle must be between 0 and 1")
    if not math.isfinite(elapsed_since_last_send) or elapsed_since_last_send < 0:
        raise ValueError("elapsed_since_last_send must be finite and non-negative")
    if duty_cycle == 0:
        return 0.0
    return max(0.0, airtime_seconds / duty_cycle - elapsed_since_last_send)

def calculate_haversine_distance(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Calculates distance in meters between vehicle and gateway using Haversine formula."""
    R = 6371000  # Earth radius in meters
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)

    a = math.sin(dphi / 2)**2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2)**2
    return 2 * R * math.asin(math.sqrt(min(1.0, max(0.0, a))))

def interpolate_pdr(sf: int, distance_m: float) -> float:
    """Linear interpolation of PDR based on Augustin et al. 2016 Fig. 7 breakpoints."""
    if sf not in LORA_PROFILES:
        raise ValueError(f"Unsupported spreading factor: {sf}")
    if not math.isfinite(distance_m) or distance_m < 0:
        raise ValueError("distance_m must be finite and non-negative")

    table = LORA_PROFILES[sf]["pdr_table"]
    # Assume perfect delivery below 650 m; the measured curves begin at 650 m.
    if distance_m < 650:
        return 1.0
    # The profiles treat distances above their last measured point as no coverage.
    if distance_m > table[-1][0]:
        return 0.0
    if distance_m == table[-1][0]:
        return table[-1][1]

    for i in range(len(table) - 1):
        x0, y0 = table[i]
        x1, y1 = table[i+1]
        if x0 <= distance_m <= x1:
            # Linear interpolation formula
            return y0 + (y1 - y0) * (distance_m - x0) / (x1 - x0)
    return 0.0


def calculate_packet_loss_probability(
    sf: int,
    distance_m: float,
    drop_rate_override: Optional[float] = None,
) -> float:
    """Return the explicit override, or the loss probability from the PDR profile."""
    if drop_rate_override is not None:
        if not math.isfinite(drop_rate_override) or not 0 <= drop_rate_override <= 1:
            raise ValueError("drop_rate_override must be between 0 and 1")
        return drop_rate_override
    return 1.0 - interpolate_pdr(sf, distance_m)


class LoRaPayloadSerializer:
    """Packs telemetry frames into a compact binary LoRa payload."""
    STRUCT_FORMAT = ">8siiHHB"

    @classmethod
    def pack(cls, frame_data: Dict[str, Any]) -> bytes:
        vehicle_id = frame_data["vehicle_id"].encode("utf-8")[:8].ljust(8, b"\x00")
        latitude = int(frame_data["latitude"] * 1e6)
        longitude = int(frame_data["longitude"] * 1e6)
        speed = int(frame_data["speed_kmh"] * 10)
        heading = int(frame_data["heading"] * 10)
        altitude = max(0, min(255, int((frame_data["altitude"] + 500) / 5)))
        return struct.pack(cls.STRUCT_FORMAT, vehicle_id, latitude, longitude, speed, heading, altitude)

    @classmethod
    def unpack(cls, payload: bytes) -> Dict[str, Any]:
        vehicle_id, latitude, longitude, speed, heading, altitude = struct.unpack(cls.STRUCT_FORMAT, payload)
        return {
            "vehicle_id": vehicle_id.decode("utf-8").rstrip("\x00"),
            "latitude": round(latitude / 1e6, 6),
            "longitude": round(longitude / 1e6, 6),
            "speed_kmh": round(speed / 10.0, 1),
            "heading": round(heading / 10.0, 1),
            "altitude": round((altitude * 5) - 500, 1),
        }

    serialize = pack
    deserialize = unpack

class LoRaChannelSimulator:
    """Simulates LoRa packet loss, airtime delay, and radio metrics."""
    def __init__(
        self,
        packet_loss_rate: float = 0.10,
        jitter_ms: float = 40.0,
        sf: int = 9,
        rng: random.Random | None = None,
    ):
        if sf not in LORA_PROFILES:
            raise ValueError(f"Unsupported spreading factor: {sf}")
        if not 0 <= packet_loss_rate <= 1:
            raise ValueError("packet_loss_rate must be between 0 and 1")
        if jitter_ms < 0:
            raise ValueError("latency and jitter must not be negative")

        self.packet_loss_rate = packet_loss_rate
        self.jitter_ms = jitter_ms
        self.sf = sf
        self.rng = rng

    @staticmethod
    def generate_radio_metrics(
        rng: random.Random | None = None,
    ) -> Dict[str, float]:
        source = rng if rng is not None else random
        return {
            "rssi": round(source.uniform(-115.0, -85.0), 1),
            "snr": round(source.uniform(-10.0, 10.0), 1),
        }

    async def transmit(
        self,
        payload: bytes,
        rng: random.Random | None = None,
    ) -> Tuple[bool, Optional[bytes], Dict[str, Any]]:
        source = rng if rng is not None else self.rng
        if source is None:
            source = random

        if source.random() < self.packet_loss_rate:
            return False, None, {}

        airtime_seconds = calculate_airtime(len(payload), self.sf)
        jitter = source.uniform(-self.jitter_ms, self.jitter_ms)
        latency_seconds = max(0.0, airtime_seconds + jitter / 1000)
        await asyncio.sleep(latency_seconds)

        metrics = self.generate_radio_metrics(source)
        metrics["airtime_delay_ms"] = round(latency_seconds * 1000, 1)
        metrics["payload_bytes"] = len(payload)
        return True, payload, metrics