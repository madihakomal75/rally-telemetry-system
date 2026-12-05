import { Test, TestingModule } from '@nestjs/testing';
import { Server, Socket } from 'socket.io';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { GeofenceService } from '../geofence/geofence.service';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import { ChannelStatsDto } from './channel-stats.dto';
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

  it('relays channel stats only from ingestors and at most once per second', async () => {
    const stream = { emit: jest.fn() };
    const toRoom = jest.fn().mockReturnValue(stream);
    const server = { to: toRoom } as unknown as Server;
    const module = await Test.createTestingModule({
      providers: [
        TelemetryGateway,
        { provide: TelemetryService, useValue: { ingest: jest.fn() } },
        { provide: GeofenceService, useValue: { isVehicleOnTrack: jest.fn() } },
        { provide: PenaltyService, useValue: { processPoint: jest.fn() } },
        { provide: LeaderboardService, useValue: { processPoint: jest.fn() } },
      ],
    }).compile();
    gateway = module.get<TelemetryGateway>(TelemetryGateway);
    gateway.server = server;
    const stats = {
      access: 'random' as const,
      collisionsEnabled: true,
      vehicles: [{
        vehicleId: 'CAR_101',
        sf: 12,
        airtimeMs: 1482.752,
        dutyCycle: 0.01,
        nextTxInS: 42.5,
        sent: 10,
        dropped: 1,
        collided: 2,
        notSent: 0,
      }],
    };
    const unauthorized = { id: 'observer', rooms: new Set(['observer']) } as unknown as Socket;
    const ingestor = {
      id: 'simulator',
      rooms: new Set(['simulator', 'telemetry:submit']),
    } as unknown as Socket;
    const now = jest.spyOn(Date, 'now').mockReturnValue(10_000);

    try {
      gateway.handleChannelStats(unauthorized, stats);
      const oversizedStats = {
        ...stats,
        oversizedField: 'x'.repeat(16 * 1024),
      };
      expect(() => gateway.handleChannelStats(ingestor, oversizedStats)).toThrow(
        'Channel stats payload exceeds the size limit',
      );
      gateway.handleChannelStats(ingestor, stats);
      now.mockReturnValue(10_500);
      gateway.handleChannelStats(ingestor, stats);
      now.mockReturnValue(11_000);
      gateway.handleChannelStats(ingestor, stats);

      expect(toRoom).toHaveBeenCalledTimes(2);
      expect(toRoom).toHaveBeenCalledWith('telemetry:stream');
      expect(stream.emit).toHaveBeenCalledTimes(2);
      expect(stream.emit).toHaveBeenCalledWith('channel:stats', stats);
    } finally {
      now.mockRestore();
      await module.close();
    }
  });

  it('validates channel stats and rejects unknown fields and oversized vehicle arrays', async () => {
    const vehicle = {
      vehicleId: 'CAR_101',
      sf: 12,
      airtimeMs: 1482.752,
      dutyCycle: 0.01,
      nextTxInS: 42.5,
      sent: 10,
      dropped: 1,
      collided: 2,
      notSent: 0,
    };
    const valid = plainToInstance(ChannelStatsDto, {
      access: 'random',
      collisionsEnabled: true,
      vehicles: [vehicle],
    });
    const validErrors = await validate(valid, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(validErrors).toHaveLength(0);

    const withUnknownField = plainToInstance(ChannelStatsDto, {
      access: 'random',
      collisionsEnabled: true,
      ignored: true,
      vehicles: [vehicle],
    });
    const unknownErrors = await validate(withUnknownField, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    expect(unknownErrors.map((error) => error.property)).toContain('ignored');

    const nestedUnknownField = plainToInstance(ChannelStatsDto, {
      access: 'random',
      collisionsEnabled: true,
      vehicles: [{ ...vehicle, ignored: true }],
    });
    const nestedErrors = await validate(nestedUnknownField, {
      whitelist: true,
      forbidNonWhitelisted: true,
      forbidUnknownValues: true,
      validationError: { target: false, value: false },
    });
    expect(nestedErrors[0].children?.[0].children?.[0].property).toBe('ignored');

    const oversized = plainToInstance(ChannelStatsDto, {
      access: 'random',
      collisionsEnabled: true,
      vehicles: Array.from({ length: 65 }, () => vehicle),
    });
    const oversizedErrors = await validate(oversized);
    expect(oversizedErrors[0].constraints).toHaveProperty('arrayMaxSize');
  });
});
