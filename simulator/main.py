import argparse
import asyncio
import json
import math
import os
import random
from bisect import bisect_left
from dataclasses import dataclass
from pathlib import Path
from typing import Sequence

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

SAMPLE_TRACK_GEOJSON = {
    "type": "Feature",
    "geometry": {
        "type": "LineString",
        "coordinates": [
            [67.0011, 24.8607, 15.0],
            [67.0055, 24.8650, 18.0],
            [67.0120, 24.8620, 22.0],
            [67.0180, 24.8700, 14.0],
            [67.0011, 24.8607, 15.0],
        ],
    },
}


@dataclass
class SimulationStats:
    generated: int = 0
    sent: int = 0
    dropped: int = 0
    not_sent: int = 0
    max_vehicle_gateway_distance_m: float = 0.0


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
    parser.add_argument(
        "--stage-length-m", type=float, default=float(os.getenv("STAGE_LENGTH_M", "6000")),
        help="stage length in meters (default: 6000; env: STAGE_LENGTH_M)",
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
    default_track = Path(__file__).resolve().parent / "tracks" / "rally_stage.geojson"
    parser.add_argument(
        "--track", type=Path, default=default_track,
        help="GeoJSON route file (default: simulator/tracks/rally_stage.geojson)",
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
    if not math.isfinite(args.stage_length_m) or args.stage_length_m <= 0:
        parser.error("--stage-length-m must be finite and greater than 0")
    return args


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
) -> None:
    if start_delay:
        await asyncio.sleep(start_delay)
    print(f"[START] {vehicle.vehicle_id} initialized (offset {vehicle.distance_traveled_m:.1f} m).")

    loop = asyncio.get_running_loop()
    last_step_at = loop.time() - vehicle.update_interval_sec
    last_transmission_at: float | None = None
    last_airtime_seconds = 0.0
    was_off_track = False
    while True:
        if last_transmission_at is not None:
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
        if random.random() < loss_probability:
            stats.dropped += 1
            print(
                f"[DROP] {vehicle.vehicle_id}: loss probability {loss_probability:.1%} "
                f"at {distance_m:.1f} m."
            )
            if at_finish:
                print(f"[FINISH] {vehicle.vehicle_id} reached the stage finish.")
                break
            await asyncio.sleep(vehicle.update_interval_sec)
            continue

        delivered, rx_bytes, metrics = await channel.transmit(payload)
        if not delivered or rx_bytes is None:
            stats.dropped += 1
            print(f"[DROP] {vehicle.vehicle_id}: packet lost on the simulated LoRa channel.")
            if at_finish:
                print(f"[FINISH] {vehicle.vehicle_id} reached the stage finish.")
                break
            await asyncio.sleep(vehicle.update_interval_sec)
            continue

        # Variable cellular/satellite backhaul delay before emitting the WebSocket frame.
        await asyncio.sleep(random.uniform(min_delay, max_delay))
        unpacked_data = LoRaPayloadSerializer.unpack(rx_bytes)
        unpacked_data["timestamp"] = frame.timestamp

        emitted = await gateway.emit_telemetry(unpacked_data, metrics)
        if emitted:
            stats.sent += 1
        else:
            stats.not_sent += 1

        if at_finish:
            print(f"[FINISH] {vehicle.vehicle_id} reached the stage finish.")
            break
        await asyncio.sleep(vehicle.update_interval_sec)


async def report_status(
    gateway: NestJSGatewayClient, stats: SimulationStats, stop_event: asyncio.Event
) -> None:
    loop = asyncio.get_running_loop()
    while not stop_event.is_set():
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
            f"Dropped: {stats.dropped} ({dropped_pct:.1f}%) | Not sent: {stats.not_sent}",
            flush=True,
        )
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=1.0)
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
    print(
        f"\n[SUMMARY] Generated {stats.generated} packets | Sent: {stats.sent} | "
        f"Dropped: {stats.dropped} ({dropped_pct:.1f}%) | Not sent: {stats.not_sent} | "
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
    if not args.track.exists():
        args.track.write_text(json.dumps(SAMPLE_TRACK_GEOJSON, indent=2), encoding="utf-8")

    gateway = NestJSGatewayClient(server_url=args.backend_url)
    await gateway.start()

    # The per-packet PDR/override check above is the only modeled loss source.
    channel = LoRaChannelSimulator(packet_loss_rate=0.0, sf=args.sf)
    stats = SimulationStats()
    stop_event = asyncio.Event()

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
    effective_stage_length_m = min(args.stage_length_m, vehicles[0].total_length_m)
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
                start_delay=index * args.stagger_s,
                off_track_car=args.off_track_car,
                scenario=args.scenario,
                duty_cycle=args.duty_cycle,
                gateways=gateways,
                scenario_started_at=scenario_started_at,
            )
        )
        for index, vehicle in enumerate(vehicles)
    ]
    status_task = asyncio.create_task(report_status(gateway, stats, stop_event))

    print(
        f"[CONFIG] Vehicles: {args.vehicles} | Loss model: "
        f"{f'override {args.drop_rate:.1%}' if args.drop_rate is not None else 'SF/distance PDR'} | "
        f"SF: {args.sf} | Duty cycle: {args.duty_cycle:.1%} | Scenario: {args.scenario} | "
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
        await asyncio.gather(*tasks, status_task, return_exceptions=True)
        await gateway.stop()
        print_summary(stats, gateway, args.off_track_car)


if __name__ == "__main__":
    arguments = parse_args()
    try:
        asyncio.run(main(arguments))
    except KeyboardInterrupt:
        print("\n[STOP] Telemetry simulator stopped cleanly.")
