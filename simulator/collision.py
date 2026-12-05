from dataclasses import dataclass
import math


@dataclass
class Transmission:
    vehicle_id: str
    gateway_id: int
    sf: int
    start_time: float
    end_time: float
    collided: bool = False


class CollisionRegistry:
    """Tracks overlapping transmissions within each gateway/SF channel."""

    def __init__(self) -> None:
        self._active: dict[tuple[int, int], list[Transmission]] = {}

    def register(
        self,
        *,
        vehicle_id: str,
        gateway_id: int,
        sf: int,
        start_time: float,
        airtime_s: float,
    ) -> Transmission:
        if not math.isfinite(start_time):
            raise ValueError("start_time must be finite")
        if not math.isfinite(airtime_s) or airtime_s <= 0:
            raise ValueError("airtime_s must be finite and greater than 0")

        transmission = Transmission(
            vehicle_id=vehicle_id,
            gateway_id=gateway_id,
            sf=sf,
            start_time=start_time,
            end_time=start_time + airtime_s,
        )
        key = (gateway_id, sf)
        active = [
            existing
            for existing in self._active.get(key, [])
            if existing.end_time > start_time
        ]

        for existing in active:
            if (
                transmission.start_time < existing.end_time
                and existing.start_time < transmission.end_time
            ):
                existing.collided = True
                transmission.collided = True

        active.append(transmission)
        self._active[key] = active
        return transmission
