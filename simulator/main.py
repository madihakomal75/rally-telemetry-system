import argparse
import asyncio
import csv
import json
import math
import os
import random
import time
from bisect import bisect_left
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Sequence

from collision import CollisionRegistry, Transmission
from gateway_client import NestJSGatewayClient
from lora_constraints import (
    LoRaPayloadSerializer,
    LoRaChannelSimulator,
    calculate_airtime,
    calculate_duty_cycle_delay,
    calculate_haversine_distance,
    calculate_packet_loss_probability,
)
from vehicle import SimulatedVehicle, TelemetryFrame

OFF_TRACK_START_SECONDS = 15.0
OFF_TRACK_DURATION_SECONDS = 90.0

@dataclass
class SimulationStats:
    generated: int = 0
    sent: int = 0
    dropped: int = 0
    collided: int = 0
    not_sent: int = 0
    max_vehicle_gateway_distance_m: float = 0.0
    pending_outcomes: list[tuple[Transmission, str]] = field(default_factory=list)
    vehicle_outcomes: dict[str, dict[str, int]] = field(default_factory=dict)
    vehicle_airtime_seconds: dict[str, float] = field(default_factory=dict)
    vehicle_last_transmission_at: dict[str, float] = field(default_factory=dict)

    def register_vehicle(self, vehicle_id: str) -> None:
        self.vehicle_outcomes.setdefault(
            vehicle_id,
            {"sent": 0, "dropped": 0, "collided": 0, "not_sent": 0},
        )

    def record_transmission(
        self, vehicle_id: str, airtime_seconds: float, transmitted_at: float
    ) -> None:
        self.register_vehicle(vehicle_id)
        self.vehicle_airtime_seconds[vehicle_id] = airtime_seconds
        self.vehicle_last_transmission_at[vehicle_id] = transmitted_at

    def record_outcome(
        self,
        outcome: str,
        transmission: Transmission | None = None,
        vehicle_id: str | None = None,
    ) -> None:
        if outcome not in ("sent", "dropped", "not_sent"):
            raise ValueError(f"Unsupported packet outcome: {outcome}")
        if transmission is not None and transmission.end_time > time.monotonic():
            self.pending_outcomes.append((transmission, outcome))
            return
        self._finalize_outcome(outcome, transmission, vehicle_id)

    def settle_pending(self, now: float | None = None) -> None:
        current_time = time.monotonic() if now is None else now
        pending = []
        for transmission, outcome in self.pending_outcomes:
            if transmission.end_time <= current_time:
                self._finalize_outcome(outcome, transmission)
            else:
                pending.append((transmission, outcome))
        self.pending_outcomes = pending

    async def drain_pending(self) -> None:
        while self.pending_outcomes:
            self.settle_pending()
            if self.pending_outcomes:
                next_end = min(
                    transmission.end_time
                    for transmission, _ in self.pending_outcomes
                )
                await asyncio.sleep(max(0.0, next_end - time.monotonic()))

    def _finalize_outcome(
        self,
        outcome: str,
        transmission: Transmission | None,
        vehicle_id: str | None = None,
    ) -> None:
        terminal_outcome = (
            "collided"
            if transmission is not None and transmission.collided
            else outcome
        )
        setattr(self, terminal_outcome, getattr(self, terminal_outcome) + 1)
        resolved_vehicle_id = (
            transmission.vehicle_id if transmission is not None else vehicle_id
        )
        if resolved_vehicle_id is not None:
            self.register_vehicle(resolved_vehicle_id)
            self.vehicle_outcomes[resolved_vehicle_id][terminal_outcome] += 1

    def assert_all_packets_resolved(self) -> None:
        terminal_count = self.sent + self.dropped + self.collided + self.not_sent
        if self.generated != terminal_count:
            raise RuntimeError(
                f"Packet outcome mismatch: generated={self.generated}, "
                f"terminal={terminal_count}"
            )


GatewayPosition = tuple[float, float]


def interpolate_route_position(line, distance_m: float) -> GatewayPosition:
    """Return a (latitude, longitude) position at a cumulative route distance."""
    coordinates, cumulative_distances, total_length_m = _route_measurements(line)
    if total_length_m <= 0:
        raise ValueError("Track centerline must have non-zero length")
    return _interpolate_route_position(
        coordinates, cumulative_distances, total_length_m, distance_m
    )


def _route_measurements(line):
    coordinates = list(line.coords)
    if len(coordinates) < 2:
        raise ValueError("Track centerline must contain at least two coordinates")

    cumulative_distances = [0.0]
    total_length_m = 0.0
    for start, end in zip(coordinates, coordinates[1:]):
        total_length_m += calculate_haversine_distance(
            start[1], start[0], end[1], end[0]
        )
        cumulative_distances.append(total_length_m)
    return coordinates, cumulative_distances, total_length_m


def _interpolate_route_position(
    coordinates, cumulative_distances, total_length_m: float, distance_m: float
) -> GatewayPosition:
    distance_m = min(max(distance_m, 0.0), total_length_m)
    end_index = min(bisect_left(cumulative_distances, distance_m), len(coordinates) - 1)
    start_index = max(0, end_index - 1)
    segment_length_m = (
        cumulative_distances[end_index] - cumulative_distances[start_index]
    )
    fraction = (
        (distance_m - cumulative_distances[start_index]) / segment_length_m
        if segment_length_m
        else 0.0
    )
    start = coordinates[start_index]
    end = coordinates[end_index]
    longitude = start[0] + (end[0] - start[0]) * fraction
    latitude = start[1] + (end[1] - start[1]) * fraction
    return latitude, longitude


def place_gateways(line, spacing_km: float) -> list[GatewayPosition]:
    """Place assumed gateways at regular haversine distances along a centerline."""
    coordinates, cumulative_distances, total_length_m = _route_measurements(line)
    if total_length_m <= 0:
        raise ValueError("Track centerline must have non-zero length")
    spacing_m = spacing_km * 1000
    gateway_distances = []
    distance_m = 0.0
    while distance_m < total_length_m:
        gateway_distances.append(distance_m)
        distance_m += spacing_m

    start = (coordinates[0][1], coordinates[0][0])
    end = (coordinates[-1][1], coordinates[-1][0])
    if calculate_haversine_distance(*start, *end) > 0.1:
        gateway_distances.append(total_length_m)
    return [
        _interpolate_route_position(
            coordinates, cumulative_distances, total_length_m, distance
        )
        for distance in gateway_distances
    ]


def nearest_gateway_distance_m(
    latitude: float,
    longitude: float,
    gateways: Sequence[GatewayPosition],
) -> float:
    return min(
        calculate_haversine_distance(latitude, longitude, gateway_lat, gateway_lon)
        for gateway_lat, gateway_lon in gateways
    )


def max_route_gateway_distance_m(line, gateways: Sequence[GatewayPosition]) -> float:
    coordinates, cumulative_distances, total_length_m = _route_measurements(line)
    sample_count = max(1, math.ceil(total_length_m / 100))
    return max(
        nearest_gateway_distance_m(
            *_interpolate_route_position(
                coordinates,
                cumulative_distances,
                total_length_m,
                total_length_m * index / sample_count,
            ),
            gateways,
        )
        for index in range(sample_count + 1)
    )


def should_drive_off_track(
    scenario: str,
    vehicle_id: str,
    elapsed_seconds: float,
    off_track_car: str,
) -> bool:
    return (
        scenario == "offtrack"
        and vehicle_id == off_track_car
        and OFF_TRACK_START_SECONDS
        <= elapsed_seconds
        < OFF_TRACK_START_SECONDS + OFF_TRACK_DURATION_SECONDS
    )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Concurrent LoRa telemetry load simulator")
    parser.add_argument(
        "--vehicles", type=int, default=int(os.getenv("VEHICLES", "3")),
        help="number of concurrent vehicles (default: 3; env: VEHICLES)",
    )
    parser.add_argument(
        "--collisions",
        choices=("on", "off"),
        default="off",
        help="enable simulated LoRa collisions (default: off)",
    )
    parser.add_argument(
        "--access",
        choices=("random", "slotted", "jitter"),
        default="random",
        help="transmission access schedule when collisions are enabled (default: random)",
    )
    parser.add_argument(
        "--seed",
        type=int,
        default=None,
        help="optional random seed for reproducible simulation runs",
    )
    parser.add_argument(
        "--drop-rate", type=float, default=os.getenv("DROP_RATE"),
        help="optional packet loss probability override (0 to 1; default: use SF/distance PDR model)",
    )
    parser.add_argument(
        "--sf", type=int, choices=(7, 9, 12), default=int(os.getenv("LORA_SF", "12")),
        help="LoRa spreading factor (default: 12; env: LORA_SF)",
    )
    parser.add_argument(
        "--duty-cycle", type=float, default=float(os.getenv("DUTY_CYCLE", "0.01")),
        help="per-vehicle duty cycle from 0 to 1; 0 disables it (default: 0.01; env: DUTY_CYCLE)",
    )
    parser.add_argument(
        "--min-delay", type=float, default=float(os.getenv("MIN_DELAY", "0.05")),
        help="minimum backhaul jitter in seconds (default: 0.05; env: MIN_DELAY)",
    )
    parser.add_argument(
        "--max-delay", type=float, default=float(os.getenv("MAX_DELAY", "0.35")),
        help="maximum backhaul jitter in seconds (default: 0.35; env: MAX_DELAY)",
    )
    parser.add_argument(
        "--duration", type=float, default=None,
        help="optional run duration in seconds; Ctrl+C stops an unlimited run",
    )
    parser.add_argument(
        "--stagger-s", type=float, default=float(os.getenv("STAGGER_S", "10")),
        help="delay between vehicle starts in seconds (default: 10; env: STAGGER_S)",
    )
    # Demo stage section, virtual checkpoints, not a real rally stage.
    stage_length_setting = os.getenv("STAGE_LENGTH_M")
    parser.add_argument(
        "--stage-length-m",
        type=float,
        default=(
            float(stage_length_setting)
            if stage_length_setting not in (None, "")
            else None
        ),
        help="optional stage length in meters (default: full route; env: STAGE_LENGTH_M)",
    )
    parser.add_argument(
        "--backend-url", default=os.getenv("BACKEND_URL", "http://localhost:3000"),
        help="NestJS gateway URL (default: BACKEND_URL or http://localhost:3000)",
    )
    parser.add_argument(
        "--off-track-car", default=os.getenv("OFF_TRACK_CAR", "CAR_102"),
        help="Vehicle ID that will deliberately go off-track for geofence testing (default: CAR_102)",
    )
    parser.add_argument(
        "--scenario",
        choices=("normal", "offtrack"),
        default=os.getenv("SCENARIO", "normal"),
        help="simulation scenario (default: normal; use offtrack for a CAR_102 test)",
    )
    default_track = (
        Path(__file__).resolve().parent / "tracks" / "hub_rally_15km.geojson"
    )
    parser.add_argument(
        "--track",
        type=Path,
        default=default_track,
        help=(
            "GeoJSON route file "
            "(default: simulator/tracks/hub_rally_15km.geojson)"
        ),
    )
    parser.add_argument(
        "--gateway-lat", type=float, default=None,
        help="assumed gateway latitude (must be used with --gateway-lon)",
    )
    parser.add_argument(
        "--gateway-lon", type=float, default=None,
        help="assumed gateway longitude (must be used with --gateway-lat)",
    )
    parser.add_argument(
        "--gateway-spacing-km", type=float, default=5.0,
        help="assumed gateway spacing along the route in km (default: 5)",
    )
    args = parser.parse_args()

    if args.vehicles < 1:
        parser.error("--vehicles must be at least 1")
    if args.drop_rate is not None and not 0 <= args.drop_rate <= 1:
        parser.error("--drop-rate must be between 0 and 1")
    if (args.gateway_lat is None) != (args.gateway_lon is None):
        parser.error("--gateway-lat and --gateway-lon must be provided together")
    if args.gateway_lat is not None and not -90 <= args.gateway_lat <= 90:
        parser.error("--gateway-lat must be between -90 and 90")
    if args.gateway_lon is not None and not -180 <= args.gateway_lon <= 180:
        parser.error("--gateway-lon must be between -180 and 180")
    if not math.isfinite(args.gateway_spacing_km) or args.gateway_spacing_km <= 0:
        parser.error("--gateway-spacing-km must be greater than 0")
    if not 0 <= args.duty_cycle <= 1:
        parser.error("--duty-cycle must be between 0 and 1")
    if args.min_delay < 0 or args.max_delay < args.min_delay:
        parser.error("delays must satisfy 0 <= --min-delay <= --max-delay")
    if args.duration is not None and args.duration <= 0:
        parser.error("--duration must be greater than 0")
    if not math.isfinite(args.stagger_s) or args.stagger_s < 0:
        parser.error("--stagger-s must be finite and non-negative")
    if args.stage_length_m is not None and (
        not math.isfinite(args.stage_length_m) or args.stage_length_m <= 0
    ):
        parser.error("--stage-length-m must be finite and greater than 0")
    return args


def reporting_interval_for(sf: int, duty_cycle: float) -> float:
    airtime_s = calculate_airtime(21, sf)
    minimum_interval_s = max(
        airtime_s,
        calculate_duty_cycle_delay(airtime_s, duty_cycle, 0),
    )
    return minimum_interval_s / 0.9


def vehicle_start_offset(
    index: int,
    vehicle_count: int,
    access: str,
    reporting_interval_s: float,
    stagger_s: float,
) -> float:
    if access == "slotted":
        return index * reporting_interval_s / vehicle_count
    return index * stagger_s


def migrate_validation_csv(output_path: Path) -> list[str]:
    required_fields = ("vehicles", "access", "collided")
    fieldnames = list(required_fields)
    if not output_path.exists():
        return fieldnames

    with output_path.open(newline="", encoding="utf-8-sig") as input_file:
        reader = csv.DictReader(input_file)
        if reader.fieldnames is None:
            raise ValueError(f"{output_path} is missing a CSV header")
        raw_fieldnames = reader.fieldnames
        normalized_fieldnames = [
            fieldname.lstrip("\ufeff").strip('"')
            for fieldname in raw_fieldnames
        ]
        fieldnames = list(
            dict.fromkeys((*normalized_fieldnames, *required_fields))
        )
        rows = [
            {
                normalized_fieldnames[index]: row.get(raw_fieldnames[index], "")
                for index in range(len(raw_fieldnames))
            }
            for row in reader
        ]
    needs_migration = (
        normalized_fieldnames != raw_fieldnames
        or any(field not in normalized_fieldnames for field in required_fields)
        or any(
            not row.get(field)
            for row in rows
            for field in required_fields
        )
    )
    if needs_migration:
        for row in rows:
            row.setdefault("vehicles", "")
            row.setdefault("access", "")
            row.setdefault("collided", "")
            row["vehicles"] = row["vehicles"] or "3"
            row["access"] = row["access"] or "none"
            row["collided"] = row["collided"] or "0"
        with output_path.open("w", newline="", encoding="utf-8-sig") as output_file:
            writer = csv.DictWriter(output_file, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(rows)
    return fieldnames


def write_validation_row(
    vehicle_count: int,
    access: str,
    collided: int,
    output_path: Path | None = None,
) -> None:
    if output_path is None:
        output_path = Path(__file__).resolve().parent / "results" / "validation.csv"
    output_path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = migrate_validation_csv(output_path)
    write_header = not output_path.exists()
    with output_path.open("a", newline="", encoding="utf-8") as output_file:
        writer = csv.DictWriter(
            output_file,
            fieldnames=fieldnames,
        )
        if write_header:
            writer.writeheader()
        row = {field: "" for field in fieldnames}
        row.update(
            {
                "vehicles": vehicle_count,
                "access": access,
                "collided": collided,
            }
        )
        writer.writerow(row)


def write_realtime_run_row(
    vehicle_count: int,
    sf: int,
    duty_cycle: float,
    duration_s: float,
    stage_length_m: float,
    access: str,
    collisions_enabled: bool,
    seed: int | None,
    gateway_mode: str,
    stats: SimulationStats,
    output_path: Path | None = None,
) -> None:
    if output_path is None:
        output_path = Path(__file__).resolve().parent / "results" / "realtime_runs.csv"

    fieldnames = (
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
    )
    collision_attempts = stats.sent + stats.dropped + stats.collided
    row = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "vehicles": vehicle_count,
        "sf": sf,
        "duty_cycle": duty_cycle,
        "duration_s": duration_s,
        "stage_length_m": stage_length_m,
        "access": access,
        "collisions_enabled": collisions_enabled,
        "seed": seed,
        "gateway_mode": gateway_mode,
        "generated": stats.generated,
        "sent": stats.sent,
        "dropped": stats.dropped,
        "collided": stats.collided,
        "not_sent": stats.not_sent,
        "collision_rate": (
            stats.collided / collision_attempts if collision_attempts else 0
        ),
    }

    output_path.parent.mkdir(parents=True, exist_ok=True)
    write_header = not output_path.exists() or output_path.stat().st_size == 0
    with output_path.open("a", newline="", encoding="utf-8") as output_file:
        writer = csv.DictWriter(output_file, fieldnames=fieldnames)
        if write_header:
            writer.writeheader()
        writer.writerow(row)


async def run_vehicle_simulation(
    vehicle: SimulatedVehicle,
    channel: LoRaChannelSimulator,
    gateway: NestJSGatewayClient,
    stats: SimulationStats,
    drop_rate_override: float | None,
    min_delay: float,
    max_delay: float,
    start_delay: float,
    off_track_car: str,
    scenario: str,
    duty_cycle: float,
    gateways: Sequence[GatewayPosition],
    scenario_started_at: float,
    collision_registry: CollisionRegistry | None = None,
    access: str = "random",
    access_rng: random.Random | None = None,
    reporting_interval_s: float | None = None,
) -> None:
    if collision_registry is not None:
        if access not in ("random", "slotted", "jitter"):
            raise ValueError(f"Unsupported access mode: {access}")
        if reporting_interval_s is None or reporting_interval_s <= 0:
            raise ValueError("reporting_interval_s must be greater than 0")

    if start_delay:
        await asyncio.sleep(start_delay)
    print(f"[START] {vehicle.vehicle_id} initialized (offset {vehicle.distance_traveled_m:.1f} m).")
    stats.register_vehicle(vehicle.vehicle_id)

    loop = asyncio.get_running_loop()
    last_step_at = loop.time() - vehicle.update_interval_sec
    last_transmission_at: float | None = None
    last_airtime_seconds = 0.0
    next_access_start_at: float | None = None
    was_off_track = False
    while True:
        if collision_registry is not None and next_access_start_at is not None:
            access_wait = next_access_start_at - loop.time()
            if access_wait > 0:
                await asyncio.sleep(access_wait)
        elif last_transmission_at is not None:
            remaining_delay = calculate_duty_cycle_delay(
                last_airtime_seconds,
                duty_cycle,
                loop.time() - last_transmission_at,
            )
            if remaining_delay:
                await asyncio.sleep(remaining_delay)

        at_finish = vehicle.distance_traveled_m >= vehicle.stage_length_m
        step_at = loop.time()
        elapsed_seconds = step_at - last_step_at
        frame: TelemetryFrame = vehicle.step(elapsed_seconds)
        last_step_at = step_at
        stats.generated += 1
        frame_dict = frame.model_dump()

        frame_dict["latitude"] += random.gauss(0, 0.00004)
        frame_dict["longitude"] += random.gauss(0, 0.00004)

        off_track = should_drive_off_track(
            scenario,
            vehicle.vehicle_id,
            step_at - scenario_started_at,
            off_track_car,
        )
        if off_track:
            frame_dict["latitude"] += 0.0011
            frame_dict["longitude"] += 0.0011
            if not was_off_track:
                print(
                    f"[GEOFENCE TEST] {vehicle.vehicle_id} deliberately went OFF-TRACK "
                    f"at {vehicle.distance_traveled_m:.1f} m from START."
                )
        elif was_off_track:
            print(
                f"[GEOFENCE TEST] {vehicle.vehicle_id} returned ON-TRACK at "
                f"{vehicle.distance_traveled_m:.1f} m from START."
            )
        was_off_track = off_track

        payload = LoRaPayloadSerializer.pack(frame_dict)
        distance_m = nearest_gateway_distance_m(
            frame_dict["latitude"],
            frame_dict["longitude"],
            gateways,
        )
        stats.max_vehicle_gateway_distance_m = max(
            stats.max_vehicle_gateway_distance_m,
            distance_m,
        )

        # Use either the distance-based PDR or the explicit override, never both.
        loss_probability = calculate_packet_loss_probability(
            channel.sf,
            distance_m,
            drop_rate_override,
        )
        last_airtime_seconds = calculate_airtime(len(payload), channel.sf)
        last_transmission_at = loop.time()
        stats.record_transmission(
            vehicle.vehicle_id,
            last_airtime_seconds,
            last_transmission_at,
        )
        transmission = None
        if collision_registry is not None:
            transmission = collision_registry.register(
                vehicle_id=vehicle.vehicle_id,
                gateway_id=0,
                sf=channel.sf,
                start_time=last_transmission_at,
                airtime_s=last_airtime_seconds,
            )
            if access == "random":
                minimum_interval_s = max(
                    last_airtime_seconds,
                    calculate_duty_cycle_delay(
                        last_airtime_seconds,
                        duty_cycle,
                        0,
                    ),
                )
                interval_mean_s = reporting_interval_s - minimum_interval_s
                if interval_mean_s <= 0:
                    raise ValueError("reporting interval must exceed the duty-cycle minimum")
                source = access_rng if access_rng is not None else random
                next_interval_s = minimum_interval_s + source.expovariate(
                    1 / interval_mean_s
                )
            elif access == "jitter":
                minimum_interval_s = max(
                    last_airtime_seconds,
                    calculate_duty_cycle_delay(
                        last_airtime_seconds,
                        duty_cycle,
                        0,
                    ),
                )
                source = access_rng if access_rng is not None else random
                next_interval_s = max(
                    minimum_interval_s,
                    0.9 * reporting_interval_s + source.uniform(
                        0,
                        0.2 * reporting_interval_s,
                    ),
                )
            else:
                next_interval_s = reporting_interval_s
            next_access_start_at = last_transmission_at + next_interval_s

        outcome_recorded = False
        try:
            if random.random() < loss_probability:
                stats.record_outcome("dropped", transmission, vehicle.vehicle_id)
                outcome_recorded = True
                print(
                    f"[DROP] {vehicle.vehicle_id}: loss probability {loss_probability:.1%} "
                    f"at {distance_m:.1f} m."
                )
            else:
                delivered, rx_bytes, metrics = await channel.transmit(payload)
                if not delivered or rx_bytes is None:
                    stats.record_outcome("dropped", transmission, vehicle.vehicle_id)
                    outcome_recorded = True
                    print(
                        f"[DROP] {vehicle.vehicle_id}: packet lost on the simulated LoRa channel."
                    )
                else:
                    if transmission is not None:
                        remaining_airtime = transmission.end_time - loop.time()
                        if remaining_airtime > 0:
                            await asyncio.sleep(remaining_airtime)
                    if transmission is None or not transmission.collided:
                        # Variable cellular/satellite backhaul delay before emitting the WebSocket frame.
                        await asyncio.sleep(random.uniform(min_delay, max_delay))
                        unpacked_data = LoRaPayloadSerializer.unpack(rx_bytes)
                        unpacked_data["timestamp"] = frame.timestamp
                        emitted = await gateway.emit_telemetry(unpacked_data, metrics)
                        outcome = "sent" if emitted else "not_sent"
                    else:
                        outcome = "sent"
                    stats.record_outcome(outcome, transmission, vehicle.vehicle_id)
                    outcome_recorded = True
        except asyncio.CancelledError:
            if not outcome_recorded:
                stats.record_outcome("not_sent", transmission, vehicle.vehicle_id)
            raise
        except Exception:
            if not outcome_recorded:
                stats.record_outcome("not_sent", transmission, vehicle.vehicle_id)
            raise

        if at_finish:
            print(f"[FINISH] {vehicle.vehicle_id} reached the stage finish.")
            break
        if collision_registry is None:
            await asyncio.sleep(vehicle.update_interval_sec)


async def report_status(
    gateway: NestJSGatewayClient, stats: SimulationStats, stop_event: asyncio.Event
) -> None:
    loop = asyncio.get_running_loop()
    while not stop_event.is_set():
        stats.settle_pending(loop.time())
        dropped_pct = 100 * stats.dropped / stats.generated if stats.generated else 0.0
        connection = "CONNECTED" if gateway.is_connected else "DISCONNECTED"
        if gateway.last_leaderboard_update_at is not None:
            staleness = loop.time() - gateway.last_leaderboard_update_at
            gateway.max_leaderboard_staleness_seconds = max(
                gateway.max_leaderboard_staleness_seconds or 0.0,
                staleness,
            )
        print(
            f"[STATUS] WS: {connection} | Generated: {stats.generated} | Sent: {stats.sent} | "
            f"Dropped: {stats.dropped} ({dropped_pct:.1f}%) | "
            f"Collided: {stats.collided} | Not sent: {stats.not_sent}",
            flush=True,
        )
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=1.0)
        except asyncio.TimeoutError:
            pass


async def report_channel_stats(
    gateway: NestJSGatewayClient,
    stats: SimulationStats,
    vehicles: Sequence[SimulatedVehicle],
    sf: int,
    duty_cycle: float,
    access: str,
    collisions_enabled: bool,
    stop_event: asyncio.Event,
    interval_s: float = 2.0,
) -> None:
    loop = asyncio.get_running_loop()
    while not stop_event.is_set():
        now = loop.time()
        stats.settle_pending(now)
        vehicle_stats = []
        for vehicle in vehicles:
            counts = stats.vehicle_outcomes.setdefault(
                vehicle.vehicle_id,
                {"sent": 0, "dropped": 0, "collided": 0, "not_sent": 0},
            )
            airtime_seconds = stats.vehicle_airtime_seconds.get(vehicle.vehicle_id, 0.0)
            last_transmission_at = stats.vehicle_last_transmission_at.get(vehicle.vehicle_id)
            next_tx_in_s = (
                calculate_duty_cycle_delay(
                    airtime_seconds,
                    duty_cycle,
                    now - last_transmission_at,
                )
                if last_transmission_at is not None
                else 0.0
            )
            vehicle_stats.append({
                "vehicleId": vehicle.vehicle_id,
                "sf": sf,
                "airtimeMs": round(airtime_seconds * 1000, 3),
                "dutyCycle": duty_cycle,
                "nextTxInS": round(next_tx_in_s, 3),
                "sent": counts["sent"],
                "dropped": counts["dropped"],
                "collided": counts["collided"],
                "notSent": counts["not_sent"],
            })

        await gateway.emit_channel_stats({
            "access": access,
            "collisionsEnabled": collisions_enabled,
            "vehicles": vehicle_stats,
        })
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=interval_s)
        except asyncio.TimeoutError:
            pass


def print_summary(
    stats: SimulationStats,
    gateway: NestJSGatewayClient,
    off_track_car: str,
) -> None:
    dropped_pct = 100 * stats.dropped / stats.generated if stats.generated else 0.0
    expected_violations = [
        event
        for event in gateway.geofence_violations
        if event.get("vehicleId") == off_track_car
    ]
    false_violations = sum(
        event.get("vehicleId") != off_track_car
        for event in gateway.geofence_violations
    )
    detection_delay = (
        (expected_violations[0]["detectedAt"] - expected_violations[0]["offTrackStartedAt"]) / 1000
        if expected_violations
        else None
    )
    stats.assert_all_packets_resolved()
    print(
        f"\n[COUNTERS] generated={stats.generated} sent={stats.sent} "
        f"dropped={stats.dropped} collided={stats.collided} not_sent={stats.not_sent}"
    )
    print(
        f"[SUMMARY] Generated {stats.generated} packets | Sent: {stats.sent} | "
        f"Dropped: {stats.dropped} ({dropped_pct:.1f}%) | "
        f"Collided: {stats.collided} | Not sent: {stats.not_sent} | "
        f"Maximum observed vehicle-gateway distance: "
        f"{stats.max_vehicle_gateway_distance_m:.1f} m"
    )
    print(
        f"[GEOFENCE METRICS] violation_detection_delay_s="
        f"{detection_delay if detection_delay is not None else 'blank'} | "
        f"false_violations={false_violations} | "
        f"violation_events={len(gateway.geofence_violations)}"
    )
    print(
        f"[LEADERBOARD METRICS] updates={gateway.leaderboard_update_count} | "
        f"max_staleness_s="
        f"{gateway.max_leaderboard_staleness_seconds if gateway.max_leaderboard_staleness_seconds is not None else 'blank'}"
    )


async def main(args: argparse.Namespace) -> None:
    if args.seed is not None:
        random.seed(args.seed)
    if not args.track.is_file():
        raise FileNotFoundError(f"Track GeoJSON not found: {args.track}")

    gateway = NestJSGatewayClient(server_url=args.backend_url)
    await gateway.start()

    # PDR models coverage loss; the optional registry models channel collisions.
    channel = LoRaChannelSimulator(
        packet_loss_rate=0.0,
        sf=args.sf,
        rng=random.Random(args.seed) if args.seed is not None else None,
    )
    stats = SimulationStats()
    stop_event = asyncio.Event()
    collision_registry = (
        CollisionRegistry() if args.collisions == "on" else None
    )
    reporting_interval_s = reporting_interval_for(args.sf, args.duty_cycle)
    effective_access = args.access if collision_registry is not None else "none"

    speed_presets = (80.0, 65.0, 90.0)
    vehicles = []
    for index in range(args.vehicles):
        vehicle = SimulatedVehicle(
            f"CAR_{101 + index}",
            str(args.track),
            base_speed_kmh=speed_presets[index] if index < len(speed_presets) else random.uniform(60, 90),
            update_interval_sec=1.0,
            stage_length_m=args.stage_length_m,
        )
        stats.register_vehicle(vehicle.vehicle_id)
        # Small per-car speed offsets avoid synchronized motion.
        vehicle.base_speed_kmh *= random.uniform(0.97, 1.03)
        vehicles.append(vehicle)

    if args.gateway_lat is not None and args.gateway_lon is not None:
        gateways = [(args.gateway_lat, args.gateway_lon)]
        gateway_source = "CLI override"
    else:
        gateways = place_gateways(vehicles[0].line, args.gateway_spacing_km)
        gateway_source = f"route centerline, {args.gateway_spacing_km:g} km spacing"
    max_route_distance_m = max_route_gateway_distance_m(vehicles[0].line, gateways)

    print(
        f"[GATEWAY] {len(gateways)} gateways | Maximum centerline vehicle-to-nearest-gateway "
        f"distance: {max_route_distance_m:.1f} m | Source: {gateway_source} | "
        f"assumed placement, not a real deployment"
    )
    effective_stage_length_m = min(
        args.stage_length_m
        if args.stage_length_m is not None
        else vehicles[0].total_length_m,
        vehicles[0].total_length_m,
    )
    print(
        f"[STAGE] Length: {effective_stage_length_m:.1f} m | "
        f"Start stagger: {args.stagger_s:g} s | "
        "demo stage section, virtual checkpoints, not a real rally stage"
    )

    scenario_started_at = asyncio.get_running_loop().time()
    tasks = [
        asyncio.create_task(
            run_vehicle_simulation(
                vehicle,
                channel,
                gateway,
                stats,
                args.drop_rate,
                args.min_delay,
                args.max_delay,
                start_delay=(
                    vehicle_start_offset(
                        index,
                        args.vehicles,
                        args.access,
                        reporting_interval_s,
                        args.stagger_s,
                    )
                    if collision_registry is not None
                    else index * args.stagger_s
                ),
                off_track_car=args.off_track_car,
                scenario=args.scenario,
                duty_cycle=args.duty_cycle,
                gateways=gateways,
                scenario_started_at=scenario_started_at,
                collision_registry=collision_registry,
                access=args.access,
                access_rng=(
                    random.Random(args.seed + (index + 1) * 1_000_003)
                    if args.seed is not None
                    else random.Random()
                ),
                reporting_interval_s=reporting_interval_s,
            )
        )
        for index, vehicle in enumerate(vehicles)
    ]
    status_task = asyncio.create_task(report_status(gateway, stats, stop_event))
    channel_stats_task = asyncio.create_task(
        report_channel_stats(
            gateway,
            stats,
            vehicles,
            args.sf,
            args.duty_cycle,
            effective_access,
            collision_registry is not None,
            stop_event,
        )
    )

    print(
        f"[CONFIG] Vehicles: {args.vehicles} | Loss model: "
        f"{f'override {args.drop_rate:.1%}' if args.drop_rate is not None else 'SF/distance PDR'} | "
        f"SF: {args.sf} | Duty cycle: {args.duty_cycle:.1%} | Scenario: {args.scenario} | "
        f"Collisions: {args.collisions} | Access: {effective_access} | Seed: {args.seed} | "
        f"Backhaul jitter: {args.min_delay:.2f}-{args.max_delay:.2f}s | "
        f"Gateway: {args.backend_url}"
    )

    try:
        if args.duration is None:
            await asyncio.gather(*tasks)
        else:
            await asyncio.sleep(args.duration)
    finally:
        stop_event.set()
        for task in tasks:
            task.cancel()
        status_task.cancel()
        channel_stats_task.cancel()
        await asyncio.gather(
            *tasks,
            status_task,
            channel_stats_task,
            return_exceptions=True,
        )
        await stats.drain_pending()
        await gateway.stop()
        run_duration_s = max(
            0.0,
            asyncio.get_running_loop().time() - scenario_started_at,
        )
        write_realtime_run_row(
            args.vehicles,
            args.sf,
            args.duty_cycle,
            run_duration_s,
            effective_stage_length_m,
            effective_access,
            collision_registry is not None,
            args.seed,
            "single" if args.gateway_lat is not None else "route",
            stats,
        )
        print_summary(stats, gateway, args.off_track_car)


if __name__ == "__main__":
    arguments = parse_args()
    try:
        asyncio.run(main(arguments))
    except KeyboardInterrupt:
        print("\n[STOP] Telemetry simulator stopped cleanly.")
