import { useEffect, useState } from 'react';
import { io, Socket } from 'socket.io-client';
import { ChannelStatsPayload, useVehicleStore } from '../store/vehicleStore';
import { LeaderboardEntry } from '../types/race';

export interface VehicleHistory {
  [vehicleId: string]: [number, number][];
}

export interface TelemetryData {
  vehicleId: string;
  latitude: number;
  longitude: number;
  altitude: number;
  speedKmh: number;
  heading: number;
  rssi: number;
  snr: number;
  timestamp: number;
  is_on_track?: boolean;
}

const SOCKET_URL = process.env.REACT_APP_WS_URL || 'http://localhost:3000';
const API_URL = process.env.REACT_APP_API_URL || 'http://localhost:3000';

export const useTelemetryStream = () => {
  const setLeaderboard = useVehicleStore((state) => state.setLeaderboard);
  const [vehicles, setVehicles] = useState<Record<string, TelemetryData>>({});
  const [history, setHistory] = useState<VehicleHistory>({});
  const [totalPackets, setTotalPackets] = useState(0);
  const [isConnected, setIsConnected] = useState(false);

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

    const socket: Socket = io(SOCKET_URL, {
      transports: ['websocket'],
      reconnectionAttempts: 10,
    });

    socket.on('connect', () => {
      socket.emit('telemetry:stream');
      setIsConnected(true);
      console.log('[WS CONNECTED] Subscribed to NestJS telemetry stream');
    });

    socket.on('disconnect', () => {
      setIsConnected(false);
      console.warn('[WS DISCONNECTED] Lost connection to gateway');
    });

    // Listen to broadcast channel from NestJS
    socket.on('telemetry:update', (data: TelemetryData) => {
      setTotalPackets((count) => count + 1);
      setVehicles((prev) => ({
        ...prev,
        [data.vehicleId]: data,
      }));
      setHistory((prev) => ({
        ...prev,
        [data.vehicleId]: [
          ...(prev[data.vehicleId] || []),
          [data.longitude, data.latitude] as [number, number],
        ].slice(-100),
      }));
    });

    socket.on('channel:stats', (data: ChannelStatsPayload) => {
      useVehicleStore.getState().updateChannelStats(data);
    });
    socket.on('leaderboard:update', (data: LeaderboardEntry[]) => {
      setLeaderboard(data);
    });

    return () => {
      active = false;
      socket.disconnect();
    };
  }, [setLeaderboard]);

  return { vehicles, history, isConnected, totalPackets };
};