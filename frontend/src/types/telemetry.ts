// types/telemetry.ts

export type VehicleStatus = 'ACTIVE' | 'DELAYED' | 'STALE' | 'OFFLINE';

export interface TelemetryPacket {
  vehicle_id: string;
  timestamp: number;         // Epoch timestamp (ms)
  sequence_id?: number;      // Anti-jitter / loss tracking
  latitude: number;
  longitude: number;
  speed: number;             // km/h
  heading: number;           // Degrees (0 - 360)
  battery_level?: number;    // Optional diagnostic
  rssi?: number;             // LoRa signal strength indicator (dBm)
  status: VehicleStatus;
  is_on_track?: boolean;
}

export interface VehicleState extends TelemetryPacket {
  last_received_at: number;  // Local client time when packet hit the browser
  packet_loss_pct: number;   // Calculated rolling packet loss percentage
}