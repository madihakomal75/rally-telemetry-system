import { Test, TestingModule } from '@nestjs/testing';
import { Logger, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { GeofenceService } from './geofence.service';

describe('GeofenceService', () => {
  let service: GeofenceService;
  let query: jest.Mock;

  beforeEach(async () => {
    query = jest.fn();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        GeofenceService,
        { provide: DataSource, useValue: { query } },
      ],
    }).compile();

    service = module.get<GeofenceService>(GeofenceService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('checks a point using longitude before latitude', async () => {
    query.mockResolvedValue([{ is_inside: false }]);

    await expect(service.isVehicleOnTrack(1, -18.77, 26.88)).resolves.toBe(
      false,
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('ST_Contains'),
      [26.88, -18.77, 1],
    );
    expect(query.mock.calls[0][0]).toContain('geofence_polygon_simplified');
  });

  it('stores the original and simplified geofence when importing a track', async () => {
    query.mockResolvedValue([{ id: 2, name: 'Test stage' }]);

    await service.importTrackFromGeoJSON({
      features: [
        {
          geometry: {
            type: 'LineString',
            coordinates: [
              [26.88, -18.77],
              [26.89, -18.78],
            ],
          },
          properties: { name: 'Test stage' },
        },
      ],
    });

    expect(query.mock.calls[0][0]).toContain('geofence_polygon_simplified');
    expect(query.mock.calls[0][0]).toContain('ST_SimplifyPreserveTopology');
  });

  it('logs the geofence database round-trip duration', async () => {
    query.mockResolvedValue([{ is_inside: true }]);
    const debugSpy = jest
      .spyOn(Logger.prototype, 'debug')
      .mockImplementation(() => undefined);

    await service.isVehicleOnTrack(1, -18.77, 26.88);

    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Geofence DB round-trip \(ST_Contains, track 1\): \d+\.\d{2} ms$/,
      ),
    );
    debugSpy.mockRestore();
  });

  it('does not treat an unknown track as on-track', async () => {
    query.mockResolvedValue([]);

    await expect(service.isVehicleOnTrack(999, -18.77, 26.88)).rejects.toThrow(
      NotFoundException,
    );
  });
});
