import csv
import math
import random
from collections import defaultdict
from pathlib import Path
from typing import Any

from collision import CollisionRegistry, Transmission
from lora_constraints import calculate_airtime, calculate_duty_cycle_delay

VEHICLE_COUNTS = (3, 5, 8)
SPREADING_FACTORS = (7, 9)
ACCESS_MODES = ("random", "slotted", "jitter")
SEEDS = (1, 2, 3)
PACKETS_PER_CELL = 2000
DUTY_CYCLE = 0.01
SLOT_GUARD_S = 0.001
FIXED_REPORTING_INTERVAL_S = 15.0
SCENARIOS = ("max_rate", "fixed_15s")


def mean_reporting_interval(
    airtime_s: float,
    duty_cycle: float = DUTY_CYCLE,
) -> tuple[float, float]:
    duty_wait_s = calculate_duty_cycle_delay(airtime_s, duty_cycle, 0)
    minimum_interval_s = max(airtime_s, duty_wait_s)
    target_mean_s = minimum_interval_s / 0.9
    return minimum_interval_s, target_mean_s


def aloha_expected_collision_rate(
    vehicle_count: int,
    airtime_s: float,
    mean_interval_s: float,
) -> float:
    if vehicle_count < 1:
        raise ValueError("vehicle_count must be at least 1")
    if not math.isfinite(airtime_s) or airtime_s <= 0:
        raise ValueError("airtime_s must be finite and greater than 0")
    if not math.isfinite(mean_interval_s) or mean_interval_s <= 0:
        raise ValueError("mean_interval_s must be finite and greater than 0")

    return 1 - math.exp(
        -2 * (vehicle_count - 1) * airtime_s / mean_interval_s
    )


def _per_vehicle_packet_counts(vehicle_count: int, packet_count: int) -> list[int]:
    return [
        packet_count // vehicle_count + (1 if index < packet_count % vehicle_count else 0)
        for index in range(vehicle_count)
    ]


def simulate_cell(
    vehicle_count: int,
    sf: int,
    access: str,
    seed: int,
    packet_count: int = PACKETS_PER_CELL,
    scenario: str = "max_rate",
) -> dict[str, Any]:
    if access not in ACCESS_MODES:
        raise ValueError(f"Unsupported access mode: {access}")
    if scenario not in SCENARIOS:
        raise ValueError(f"Unsupported scenario: {scenario}")
    if vehicle_count not in VEHICLE_COUNTS:
        raise ValueError(f"vehicle_count must be one of {VEHICLE_COUNTS}")
    if packet_count < vehicle_count:
        raise ValueError("packet_count must be at least vehicle_count")
    if scenario == "fixed_15s" and sf != 7:
        raise ValueError("fixed_15s is only duty-cycle compliant for SF7")

    airtime_s = calculate_airtime(21, sf)
    minimum_interval_s, target_mean_s = mean_reporting_interval(
        airtime_s,
        DUTY_CYCLE,
    )
    if scenario == "fixed_15s":
        target_mean_s = FIXED_REPORTING_INTERVAL_S
    if target_mean_s < minimum_interval_s:
        raise ValueError(
            f"{scenario} interval is below the duty-cycle minimum for SF{sf}"
        )
    if target_mean_s / vehicle_count < airtime_s + SLOT_GUARD_S:
        raise ValueError("T/N must be at least airtime plus the slot guard")

    events: list[tuple[float, int, int]] = []
    packet_counts = _per_vehicle_packet_counts(vehicle_count, packet_count)
    for vehicle_index, count in enumerate(packet_counts):
        rng = random.Random(seed + vehicle_index * 1_000_003)
        if access == "slotted":
            phase_s = vehicle_index * target_mean_s / vehicle_count
            events.extend(
                (phase_s + packet_index * target_mean_s, vehicle_index, packet_index)
                for packet_index in range(count)
            )
            continue

        start_time = 0.0
        for packet_index in range(count):
            if access == "random":
                interval_s = minimum_interval_s + rng.expovariate(
                    1 / (target_mean_s - minimum_interval_s)
                )
            else:
                interval_s = 0.9 * target_mean_s + rng.uniform(
                    0, 0.2 * target_mean_s
                )
            if interval_s < minimum_interval_s:
                raise RuntimeError("access schedule violated the duty-cycle interval")
            start_time += interval_s
            events.append((start_time, vehicle_index, packet_index))

    events.sort(key=lambda event: (event[0], event[1], event[2]))
    registry = CollisionRegistry()
    transmissions: list[Transmission] = []
    for start_time, vehicle_index, _ in events:
        transmissions.append(
            registry.register(
                vehicle_id=f"CAR_{101 + vehicle_index}",
                gateway_id=0,
                sf=sf,
                start_time=start_time,
                airtime_s=airtime_s,
            )
        )

    collided = sum(transmission.collided for transmission in transmissions)
    return {
        "N": vehicle_count,
        "SF": sf,
        "T_s": target_mean_s,
        "scenario": scenario,
        "access": access,
        "seed": seed,
        "packets": len(transmissions),
        "collided": collided,
        "collision_rate": collided / len(transmissions),
        "aloha_expected": aloha_expected_collision_rate(
            vehicle_count,
            airtime_s,
            target_mean_s,
        ),
    }


def run_study(
    output_path: Path | None = None,
) -> list[dict[str, Any]]:
    rows = [
        simulate_cell(vehicle_count, sf, access, seed)
        for vehicle_count in VEHICLE_COUNTS
        for sf in SPREADING_FACTORS
        for access in ACCESS_MODES
        for seed in SEEDS
    ]
    rows.extend(
        simulate_cell(
            vehicle_count,
            7,
            access,
            seed,
            scenario="fixed_15s",
        )
        for vehicle_count in VEHICLE_COUNTS
        for access in ACCESS_MODES
        for seed in SEEDS
    )

    if output_path is None:
        output_path = Path(__file__).resolve().parent / "results" / "collision_study.csv"
    output_path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = (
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
    )
    with output_path.open("w", newline="", encoding="utf-8") as output_file:
        writer = csv.DictWriter(output_file, fieldnames=fieldnames)
        writer.writeheader()
        writer.writerows(rows)
    return rows


def print_summary(rows: list[dict[str, Any]]) -> None:
    grouped: dict[tuple[str, int, int, str], list[dict[str, Any]]] = defaultdict(list)
    for row in rows:
        grouped[
            (row["scenario"], row["N"], row["SF"], row["access"])
        ].append(row)

    print("FIXED_15S duty-cycle compliance at 1%:")
    for sf in (7, 9, 12):
        airtime_s = calculate_airtime(21, sf)
        minimum_interval_s, _ = mean_reporting_interval(airtime_s)
        compliance = (
            "compliant"
            if FIXED_REPORTING_INTERVAL_S >= minimum_interval_s
            else "NOT compliant"
        )
        skipped = "; skipped from fixed_15s" if sf != 7 else ""
        print(
            f"SF{sf}: T_min={minimum_interval_s:.2f}s, "
            f"T=15s is {compliance}{skipped}"
        )

    print("scenario,N,SF,access,mean_collision_rate,mean_aloha_expected")
    for (scenario, vehicle_count, sf, access), group in sorted(grouped.items()):
        mean_rate = sum(row["collision_rate"] for row in group) / len(group)
        mean_expected = sum(row["aloha_expected"] for row in group) / len(group)
        print(
            f"{scenario},{vehicle_count},{sf},{access},"
            f"{mean_rate:.6f},{mean_expected:.6f}"
        )


if __name__ == "__main__":
    print_summary(run_study())
