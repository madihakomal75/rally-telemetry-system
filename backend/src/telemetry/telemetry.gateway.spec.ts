import { Test, TestingModule } from '@nestjs/testing';
import { Server, Socket } from 'socket.io';
import { GeofenceService } from '../geofence/geofence.service';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import { PenaltyService } from './penalty.service';
import { TelemetryGateway } from './telemetry.gateway';
import { TelemetryService } from './telemetry.service';

describe('TelemetryGateway', () => {
  let gateway: TelemetryGateway;

  it('keeps telemetry delivery non-blocking while leaderboard work is pending', async () => {
    const stream = { emit: jest.fn() };
    const server = {
      to: jest.fn().mockReturnValue(stream),
    } as unknown as Server;
    const telemetryService = { ingest: jest.fn() };
    const geofenceService = {
      isVehicleOnTrack: jest.fn().mockResolvedValue(false),
    };
    const penaltyService = {
      processPoint: jest.fn().mockReturnValue({
        event: 'geofence:violation',
        payload: {
          vehicleId: 'CAR_102',
          offTrackStartedAt: 1_000,
          detectedAt: 3_000,
        },
      }),
    };
    let resolveLeaderboard!: (value: null) => void;
    const pendingLeaderboard = new Promise<null>((resolve) => {
      resolveLeaderboard = resolve;
    });
    const leaderboardService = {
      processPoint: jest.fn().mockReturnValue(pendingLeaderboard),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TelemetryGateway,
        { provide: TelemetryService, useValue: telemetryService },
        { provide: GeofenceService, useValue: geofenceService },
        { provide: PenaltyService, useValue: penaltyService },
        { provide: LeaderboardService, useValue: leaderboardService },
      ],
    }).compile();

    gateway = module.get<TelemetryGateway>(TelemetryGateway);
    gateway.server = server;

    const packet = {
      vehicleId: 'CAR_102',
      latitude: -18.77,
      longitude: 26.88,
      speedKmh: 80,
      heading: 120,
      rssi: -90,
      snr: 5,
      timestamp: 3_000,
    };
    await gateway.handleTelemetrySubmit(
      { join: jest.fn().mockResolvedValue(undefined) } as unknown as Socket,
      packet,
    );

    expect(telemetryService.ingest).toHaveBeenCalledWith(
      expect.objectContaining({ vehicleId: 'CAR_102', timestamp: 3_000 }),
    );
    expect(stream.emit).toHaveBeenCalledWith(
      'telemetry:update',
      expect.objectContaining({ vehicleId: 'CAR_102', is_on_track: false }),
    );
    expect(stream.emit).toHaveBeenCalledWith(
      'geofence:violation',
      expect.objectContaining({ vehicleId: 'CAR_102' }),
    );

    resolveLeaderboard(null);
    await pendingLeaderboard;
  });
});
