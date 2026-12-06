export interface GeofenceViolation {
  vehicleId: string;
  offTrackStartedAt: number;
  detectedAt: number;
}

export interface LeaderboardEntry {
  rank: number;
  vehicleId: string;
  elapsedSeconds: number;
  penaltySeconds: number;
  totalSeconds: number;
  checkpointsCompleted?: number;
}
