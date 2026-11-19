import { Injectable } from '@nestjs/common';

const DEFAULT_DEBOUNCE_SEC = 2;
// assumed, not from regulations
const DEFAULT_PENALTY_SEC_PER_SEC_OFF = 1;

export interface GeofenceViolationPayload {
  vehicleId: string;
  offTrackStartedAt: number;
  detectedAt: number;
}

export interface GeofenceClearedPayload {
  vehicleId: string;
  offTrackStartedAt: number;
  clearedAt: number;
  offTrackSeconds: number;
  accumulatedOffTrackSeconds: number;
  penaltySeconds: number;
  totalPenaltySeconds: number;
}

export type GeofencePenaltyEvent =
  | {
      event: 'geofence:violation';
      payload: GeofenceViolationPayload;
    }
  | {
      event: 'geofence:cleared';
      payload: GeofenceClearedPayload;
    };

interface VehiclePenaltyState {
  lastProcessedTimestamp: number;
  candidateOffTrackStartedAt: number | null;
  offTrackStartedAt: number | null;
  accumulatedOffTrackSeconds: number;
  totalPenaltySeconds: number;
}

@Injectable()
export class PenaltyService {
  private readonly vehicles = new Map<string, VehiclePenaltyState>();
  private readonly debounceSec: number;
  private readonly penaltySecPerSecOff: number;

  constructor() {
    this.debounceSec = this.readNonNegativeNumber(
      'DEBOUNCE_SEC',
      DEFAULT_DEBOUNCE_SEC,
    );
    this.penaltySecPerSecOff = this.readNonNegativeNumber(
      'PENALTY_SEC_PER_SEC_OFF',
      DEFAULT_PENALTY_SEC_PER_SEC_OFF,
    );
  }

  processPoint(
    vehicleId: string,
    timestamp: number,
    isOnTrack: boolean,
  ): GeofencePenaltyEvent | null {
    let state = this.vehicles.get(vehicleId);
    if (!state) {
      state = {
        lastProcessedTimestamp: Number.NEGATIVE_INFINITY,
        candidateOffTrackStartedAt: null,
        offTrackStartedAt: null,
        accumulatedOffTrackSeconds: 0,
        totalPenaltySeconds: 0,
      };
      this.vehicles.set(vehicleId, state);
    }

    if (timestamp <= state.lastProcessedTimestamp) return null;
    state.lastProcessedTimestamp = timestamp;

    if (isOnTrack) {
      state.candidateOffTrackStartedAt = null;
      if (state.offTrackStartedAt === null) return null;

      const offTrackStartedAt = state.offTrackStartedAt;
      const offTrackSeconds = (timestamp - offTrackStartedAt) / 1000;
      const penaltySeconds = offTrackSeconds * this.penaltySecPerSecOff;
      state.accumulatedOffTrackSeconds += offTrackSeconds;
      state.totalPenaltySeconds += penaltySeconds;
      state.offTrackStartedAt = null;

      return {
        event: 'geofence:cleared',
        payload: {
          vehicleId,
          offTrackStartedAt,
          clearedAt: timestamp,
          offTrackSeconds,
          accumulatedOffTrackSeconds: state.accumulatedOffTrackSeconds,
          penaltySeconds,
          totalPenaltySeconds: state.totalPenaltySeconds,
        },
      };
    }

    if (state.offTrackStartedAt !== null) return null;
    if (state.candidateOffTrackStartedAt === null) {
      state.candidateOffTrackStartedAt = timestamp;
    }

    const offTrackStartedAt = state.candidateOffTrackStartedAt;
    if (offTrackStartedAt === null) {
      throw new Error(`Missing candidate off-track start for ${vehicleId}`);
    }
    if (timestamp - offTrackStartedAt < this.debounceSec * 1000) return null;
    state.offTrackStartedAt = offTrackStartedAt;

    return {
      event: 'geofence:violation',
      payload: {
        vehicleId,
        offTrackStartedAt,
        detectedAt: timestamp,
      },
    };
  }

  getTotalPenaltySecondsAt(vehicleId: string, timestamp: number): number {
    const state = this.vehicles.get(vehicleId);
    if (!state) return 0;
    if (state.offTrackStartedAt === null) return state.totalPenaltySeconds;

    const activeOffTrackSeconds = Math.max(
      0,
      (timestamp - state.offTrackStartedAt) / 1000,
    );
    return (
      state.totalPenaltySeconds +
      activeOffTrackSeconds * this.penaltySecPerSecOff
    );
  }

  private readNonNegativeNumber(name: string, defaultValue: number): number {
    const rawValue = process.env[name];
    if (rawValue === undefined) return defaultValue;

    const value = Number(rawValue);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${name} must be a finite non-negative number`);
    }
    return value;
  }
}
