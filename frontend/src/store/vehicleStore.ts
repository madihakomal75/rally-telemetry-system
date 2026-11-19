// store/vehicleStore.ts
import { create } from 'zustand';
import { VehicleState, TelemetryPacket } from '../types/telemetry';
import { GeofenceViolation, LeaderboardEntry } from '../types/race';

interface VehicleStore {
  vehicles: Record<string, VehicleState>;
  selectedVehicleId: string | null;
  violations: Record<string, GeofenceViolation>;
  leaderboard: LeaderboardEntry[];
  updateTelemetry: (packet: TelemetryPacket) => void;
  startViolation: (violation: GeofenceViolation) => void;
  clearViolation: (vehicleId: string) => void;
  setLeaderboard: (leaderboard: LeaderboardEntry[]) => void;
  selectVehicle: (id: string | null) => void;
}

export const useVehicleStore = create<VehicleStore>((set) => ({
  vehicles: {},
  selectedVehicleId: null,
  violations: {},
  leaderboard: [],

  updateTelemetry: (packet: TelemetryPacket) =>
    set((state) => {
      const existing = state.vehicles[packet.vehicle_id];
      const now = Date.now();

      return {
        vehicles: {
          ...state.vehicles,
          [packet.vehicle_id]: {
            ...packet,
            last_received_at: now,
            packet_loss_pct: existing ? existing.packet_loss_pct : 0, // Week 2 calculate hoga
          },
        },
      };
    }),

  startViolation: (violation: GeofenceViolation) =>
    set((state) => ({
      violations: { ...state.violations, [violation.vehicleId]: violation },
    })),

  clearViolation: (vehicleId: string) =>
    set((state) => {
      const violations = { ...state.violations };
      delete violations[vehicleId];
      return { violations };
    }),

  setLeaderboard: (leaderboard: LeaderboardEntry[]) => set({ leaderboard }),

  selectVehicle: (id: string | null) => set({ selectedVehicleId: id }),
}));