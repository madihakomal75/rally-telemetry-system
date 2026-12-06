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

describe('useTelemetrySocket channel statistics', () => {
  afterEach(() => {
    Object.keys(mockEventHandlers).forEach((event) => delete mockEventHandlers[event]);
    useVehicleStore.setState({ channelStats: null });
    jest.restoreAllMocks();
  });

  it('stores the latest channel stats delivered to the main map socket', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => [],
    } as Response);
    const { useTelemetrySocket } = await import('./useTelemetrySocket');
    const { unmount } = renderHook(() => useTelemetrySocket());
    const event: ChannelStatsPayload = {
      access: 'slotted',
      collisionsEnabled: true,
      vehicles: [{
        vehicleId: 'CAR_101',
        sf: 9,
        airtimeMs: 185.34,
        dutyCycle: 0.01,
        nextTxInS: 2,
        sent: 4,
        dropped: 1,
        collided: 1,
        notSent: 0,
      }],
    };

    act(() => mockEventHandlers['channel:stats'](event));

    expect(useVehicleStore.getState().channelStats?.vehicles.CAR_101).toEqual(
      event.vehicles[0],
    );
    unmount();
  });
});
