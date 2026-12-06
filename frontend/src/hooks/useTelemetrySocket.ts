// hooks/useTelemetrySocket.ts
import { useEffect, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import { ChannelStatsPayload, useVehicleStore } from '../store/vehicleStore';
import { TelemetryPacket } from '../types/telemetry';
import { GeofenceViolation, LeaderboardEntry } from '../types/race';

const SOCKET_URL = process.env.REACT_APP_WS_URL || 'http://localhost:3000';
const API_URL = process.env.REACT_APP_API_URL || 'http://localhost:3000';

interface GeofenceCleared {
  vehicleId: string;
}

interface GatewayTelemetryPacket {
  vehicleId: string;
  timestamp: number;
  latitude: number;
  longitude: number;
  speedKmh: number;
  heading: number;
  rssi: number;
  is_on_track: boolean;
}

export const useTelemetrySocket = () => {
  const socketRef = useRef<Socket | null>(null);
  const updateTelemetry = useVehicleStore((state) => state.updateTelemetry);
  const startViolation = useVehicleStore((state) => state.startViolation);
  const clearViolation = useVehicleStore((state) => state.clearViolation);
  const setLeaderboard = useVehicleStore((state) => state.setLeaderboard);
  const updateChannelStats = useVehicleStore((state) => state.updateChannelStats);

  useEffect(() => {
    let active = true;
    const loadLeaderboard = async () => {
      try {
        const response = await fetch(`${API_URL}/api/v1/leaderboard`);
        if (!response.ok) {
          throw new Error(`Leaderboard request failed: ${response.status}`);
        }
        const leaderboard = (await response.json()) as LeaderboardEntry[];
        if (active) setLeaderboard(leaderboard);
      } catch (error: unknown) {
        console.error('Failed to load leaderboard:', error);
      }
    };
    void loadLeaderboard();

    socketRef.current = io(SOCKET_URL, {
      transports: ['websocket'],
      autoConnect: true,
    });

    socketRef.current.on('connect', () => {
      socketRef.current?.emit('telemetry:stream');
    });

    socketRef.current.on('telemetry:update', (packet: GatewayTelemetryPacket) => {
      const telemetryPacket: TelemetryPacket = {
        vehicle_id: packet.vehicleId,
        timestamp: packet.timestamp,
        latitude: packet.latitude,
        longitude: packet.longitude,
        speed: packet.speedKmh,
        heading: packet.heading,
        status: 'ACTIVE',
        rssi: packet.rssi,
        is_on_track: packet.is_on_track,
      };
      updateTelemetry(telemetryPacket);
    });
    socketRef.current.on('channel:stats', (stats: ChannelStatsPayload) =>
      updateChannelStats(stats),
    );
    socketRef.current.on(
      'geofence:violation',
      (violation: GeofenceViolation) => startViolation(violation),
    );
    socketRef.current.on('geofence:cleared', (event: GeofenceCleared) =>
      clearViolation(event.vehicleId),
    );
    socketRef.current.on(
      'leaderboard:update',
      (leaderboard: LeaderboardEntry[]) => setLeaderboard(leaderboard),
    );

    return () => {
      active = false;
      if (socketRef.current) {
        socketRef.current.disconnect();
      }
    };
  }, [clearViolation, setLeaderboard, startViolation, updateChannelStats, updateTelemetry]);
};