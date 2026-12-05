// store/vehicleStore.ts
import { create } from 'zustand';
import { VehicleState, TelemetryPacket } from '../types/telemetry';
import { GeofenceViolation, LeaderboardEntry } from '../types/race';

export interface VehicleChannelStats {
  vehicleId: string;
  sf: number;
  airtimeMs: number;
  dutyCycle: number;
  nextTxInS: number;
  sent: number;
  dropped: number;
  collided: number;
  notSent: number;
}

export interface ChannelStatsPayload {
  access: 'random' | 'slotted' | 'jitter' | 'none';
  collisionsEnabled: boolean;
  vehicles: VehicleChannelStats[];
}

export interface ChannelStatsState extends Omit<ChannelStatsPayload, 'vehicles'> {
  vehicles: Record<string, VehicleChannelStats>;
  receivedAt: number;
}

interface VehicleStore {
  vehicles: Record<string, VehicleState>;
  selectedVehicleId: string | null;
  violations: Record<string, GeofenceViolation>;
  leaderboard: LeaderboardEntry[];
  channelStats: ChannelStatsState | null;
  updateTelemetry: (packet: TelemetryPacket) => void;
  updateChannelStats: (stats: ChannelStatsPayload) => void;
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
  channelStats: null,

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

  updateChannelStats: (stats: ChannelStatsPayload) =>
    set({
      channelStats: {
        access: stats.access,
        collisionsEnabled: stats.collisionsEnabled,
        vehicles: stats.vehicles.reduce<Record<string, VehicleChannelStats>>(
          (vehicles, vehicle) => {
            vehicles[vehicle.vehicleId] = vehicle;
            return vehicles;
          },
          {},
        ),
        receivedAt: Date.now(),
      },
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