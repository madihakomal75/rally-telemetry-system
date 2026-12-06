import React from 'react';
import { render, screen } from '@testing-library/react';
import { RaceOverlay } from './RaceOverlay';

describe('RaceOverlay', () => {
  it('shows vehicle and live off-track duration', () => {
    render(
      <RaceOverlay
        violations={{
          CAR_102: {
            vehicleId: 'CAR_102',
            offTrackStartedAt: 1_000,
            detectedAt: 3_000,
          },
        }}
        leaderboard={[]}
        now={6_000}
      />,
    );

    expect(screen.getByRole('alert')).toHaveTextContent('CAR_102 off-track');
    expect(screen.getByRole('alert')).toHaveTextContent('Off-track time: 5.0 s');
  });

  it('shows rank, total time and penalty from live leaderboard data', () => {
    render(
      <RaceOverlay
        violations={{}}
        leaderboard={[
          {
            rank: 1,
            vehicleId: 'CAR_101',
            elapsedSeconds: 100,
            penaltySeconds: 5,
            totalSeconds: 105,
            checkpointsCompleted: 3,
          },
        ]}
        now={0}
      />,
    );

    expect(screen.getByRole('table')).toHaveTextContent('1CAR_101FINISHED · 105.0 s5.0 s');
  });

  it('shows checkpoint progress for unfinished vehicles', () => {
    render(
      <RaceOverlay
        violations={{}}
        leaderboard={[
          {
            rank: 1,
            vehicleId: 'CAR_101',
            elapsedSeconds: 0,
            penaltySeconds: 0,
            totalSeconds: 0,
            checkpointsCompleted: 1,
          },
        ]}
        now={0}
      />,
    );

    expect(screen.getByRole('table')).toHaveTextContent('1CAR_101CP 1/30.0 s');
  });
});
