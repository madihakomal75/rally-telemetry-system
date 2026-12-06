import { act, renderHook } from '@testing-library/react';
import { ChannelStatsPayload, useVehicleStore } from '../store/vehicleStore';

const mockEventHandlers: Record<string, (data: any) => void> = {};

jest.mock('socket.io-client', () => ({
  io: jest.fn(() => ({
    on: jest.fn((event: string, handler: (data: any) => void) => {
      mockEventHandlers[event] = handler;
    }),
    emit: jest.fn(),
    disconnect: jest.fn(),
  })),
}));

describe('useTelemetryStream channel stats', () => {
  beforeEach(() => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => [],
    } as Response);
  });

  afterEach(() => {
    Object.keys(mockEventHandlers).forEach((event) => delete mockEventHandlers[event]);
    useVehicleStore.setState({ channelStats: null, leaderboard: [] });
    jest.restoreAllMocks();
  });

  it('stores the latest channel stats by vehicle when the event arrives', () => {
    const { useTelemetryStream } = require('./telemetrySocket') as typeof import('./telemetrySocket');
    const { unmount } = renderHook(() => useTelemetryStream());
    const event: ChannelStatsPayload = {
      access: 'slotted',
      collisionsEnabled: false,
      vehicles: [{
        vehicleId: 'CAR_104',
        sf: 9,
        airtimeMs: 185.34,
        dutyCycle: 0.01,
        nextTxInS: 18.5,
        sent: 3,
        dropped: 1,
        collided: 0,
        notSent: 1,
      }],
    };

    act(() => {
      mockEventHandlers['channel:stats'](event);
    });

    expect(useVehicleStore.getState().channelStats).toMatchObject({
      access: 'slotted',
      collisionsEnabled: false,
      vehicles: { CAR_104: event.vehicles[0] },
    });
    expect(useVehicleStore.getState().channelStats?.receivedAt).toEqual(expect.any(Number));
    const leaderboard = [{
      rank: 1,
      vehicleId: 'CAR_104',
      elapsedSeconds: 30,
      penaltySeconds: 0,
      totalSeconds: 30,
      checkpointsCompleted: 3,
    }];
    act(() => mockEventHandlers['leaderboard:update'](leaderboard));
    expect(useVehicleStore.getState().leaderboard).toEqual(leaderboard);
    unmount();
  });
});
