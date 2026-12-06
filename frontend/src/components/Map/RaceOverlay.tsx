import React from 'react';
import { GeofenceViolation, LeaderboardEntry } from '../../types/race';

interface RaceOverlayProps {
  violations: Record<string, GeofenceViolation>;
  leaderboard: LeaderboardEntry[];
  now: number;
}

const formatSeconds = (seconds: number): string => `${seconds.toFixed(1)} s`;
const formatLeaderboardProgress = (entry: LeaderboardEntry): string =>
  entry.checkpointsCompleted === 3
    ? `FINISHED · ${formatSeconds(entry.totalSeconds)}`
    : `CP ${entry.checkpointsCompleted ?? 0}/3`;

export const RaceOverlay: React.FC<RaceOverlayProps> = ({
  violations,
  leaderboard,
  now,
}) => (
  <aside
    aria-label="Race status"
    style={{
      position: 'absolute',
      top: '1rem',
      left: '1rem',
      zIndex: 1000,
      display: 'grid',
      gap: '0.75rem',
      width: 'min(22rem, calc(100vw - 3rem))',
      maxHeight: '75vh',
      overflowY: 'auto',
      color: '#f8fafc',
      fontFamily: 'sans-serif',
    }}
  >
    {Object.values(violations).map((violation) => (
      <section
        key={violation.vehicleId}
        role="alert"
        aria-live="assertive"
        style={{
          padding: '0.8rem 1rem',
          border: '1px solid #fb7185',
          borderRadius: '0.5rem',
          background: 'rgba(127, 29, 29, 0.94)',
        }}
      >
        <strong>{violation.vehicleId} off-track</strong>
        <div>
          Off-track time:{' '}
          {formatSeconds(Math.max(0, (now - violation.offTrackStartedAt) / 1000))}
        </div>
      </section>
    ))}

    <section
      aria-label="Leaderboard"
      style={{
        padding: '0.8rem',
        border: '1px solid #475569',
        borderRadius: '0.5rem',
        background: 'rgba(15, 23, 42, 0.94)',
      }}
    >
      <h2 style={{ margin: '0 0 0.6rem', fontSize: '1rem' }}>Leaderboard</h2>
      <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left' }}>
        <thead>
          <tr>
            <th scope="col">Rank</th>
            <th scope="col">Vehicle</th>
            <th scope="col">Progress / Time</th>
            <th scope="col">Penalty</th>
          </tr>
        </thead>
        <tbody>
          {leaderboard.map((entry) => (
            <tr key={entry.vehicleId}>
              <td>{entry.rank}</td>
              <td>{entry.vehicleId}</td>
              <td>{formatLeaderboardProgress(entry)}</td>
              <td>{formatSeconds(entry.penaltySeconds)}</td>
            </tr>
          ))}
          {leaderboard.length === 0 && (
            <tr>
              <td colSpan={4}>Waiting for checkpoint crossings...</td>
            </tr>
          )}
        </tbody>
      </table>
    </section>
  </aside>
);
