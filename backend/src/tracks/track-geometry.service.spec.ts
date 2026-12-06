import { NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  createCheckpointDistances,
  TrackGeometryService,
} from './track-geometry.service';

describe('createCheckpointDistances', () => {
  it('creates start, spaced checkpoints, and finish for a full stage', () => {
    expect(createCheckpointDistances(15_000, 5_000)).toEqual([
      { checkpoint_id: 'START', sequence: 0, progress_m: 0 },
      { checkpoint_id: 'CP1', sequence: 1, progress_m: 5_000 },
      { checkpoint_id: 'CP2', sequence: 2, progress_m: 10_000 },
      { checkpoint_id: 'FINISH', sequence: 3, progress_m: 15_000 },
    ]);
  });

  it('does not duplicate finish when stage length is an exact spacing multiple', () => {
    expect(createCheckpointDistances(10_000, 5_000)).toEqual([
      { checkpoint_id: 'START', sequence: 0, progress_m: 0 },
      { checkpoint_id: 'CP1', sequence: 1, progress_m: 5_000 },
      { checkpoint_id: 'FINISH', sequence: 2, progress_m: 10_000 },
    ]);
  });

  it('rejects invalid stage length and checkpoint spacing', () => {
    expect(() => createCheckpointDistances(0, 5_000)).toThrow(
      'Stage length must be finite and greater than 0',
    );
    expect(() => createCheckpointDistances(10_000, Number.NaN)).toThrow(
      'Checkpoint spacing must be finite and greater than 0',
    );
  });
});

describe('TrackGeometryService', () => {
  let originalStageLengthM: string | undefined;
  let originalCheckpointSpacingM: string | undefined;
  let query: jest.Mock;

  beforeEach(() => {
    originalStageLengthM = process.env.STAGE_LENGTH_M;
    originalCheckpointSpacingM = process.env.CHECKPOINT_SPACING_M;
    delete process.env.STAGE_LENGTH_M;
    process.env.CHECKPOINT_SPACING_M = '5000';
    query = jest.fn();
  });

  afterEach(() => {
    if (originalStageLengthM === undefined) {
      delete process.env.STAGE_LENGTH_M;
    } else {
      process.env.STAGE_LENGTH_M = originalStageLengthM;
    }
    if (originalCheckpointSpacingM === undefined) {
      delete process.env.CHECKPOINT_SPACING_M;
    } else {
      process.env.CHECKPOINT_SPACING_M = originalCheckpointSpacingM;
    }
  });

  it('uses the loaded route length and returns checkpoint coordinates', async () => {
    query
      .mockResolvedValueOnce([
        {
          id: 1,
          name: 'Test stage',
          centerline: { type: 'LineString', coordinates: [] },
          corridor: { type: 'Polygon', coordinates: [] },
          boundary: { type: 'Polygon', coordinates: [] },
          route_length_m: '15000',
          stage_length_m: '15000',
          utm_srid: 32642,
        },
      ])
      .mockResolvedValueOnce([
        {
          checkpoint_id: 'START',
          sequence: 0,
          longitude: '66.8',
          latitude: '25.0',
          progress_m: '0',
        },
        {
          checkpoint_id: 'CP1',
          sequence: 1,
          longitude: '66.81',
          latitude: '25.0',
          progress_m: '5000',
        },
        {
          checkpoint_id: 'CP2',
          sequence: 2,
          longitude: '66.82',
          latitude: '25.0',
          progress_m: '10000',
        },
        {
          checkpoint_id: 'FINISH',
          sequence: 3,
          longitude: '66.83',
          latitude: '25.0',
          progress_m: '15000',
        },
      ]);
    const service = new TrackGeometryService({
      query,
    } as unknown as DataSource);

    await expect(service.getTrackRoute(1)).resolves.toMatchObject({
      route_length_m: 15_000,
      stage_length_m: 15_000,
      checkpoints: [
        { checkpoint_id: 'START', progress_m: 0 },
        { checkpoint_id: 'CP1', progress_m: 5_000 },
        { checkpoint_id: 'CP2', progress_m: 10_000 },
        { checkpoint_id: 'FINISH', progress_m: 15_000 },
      ],
    });
    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('ST_Length(metric_track.metric_centerline)'),
      [1, null],
    );
    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('ST_LineInterpolatePoint'),
      [
        1,
        null,
        JSON.stringify([
          { checkpoint_id: 'START', sequence: 0, progress_m: 0 },
          { checkpoint_id: 'CP1', sequence: 1, progress_m: 5_000 },
          { checkpoint_id: 'CP2', sequence: 2, progress_m: 10_000 },
          { checkpoint_id: 'FINISH', sequence: 3, progress_m: 15_000 },
        ]),
      ],
    );
  });

  it('uses an explicit stage-length override when configured', async () => {
    process.env.STAGE_LENGTH_M = '7000';
    query
      .mockResolvedValueOnce([
        {
          id: 1,
          name: 'Test stage',
          centerline: { type: 'LineString', coordinates: [] },
          corridor: null,
          boundary: null,
          route_length_m: '15000',
          stage_length_m: '7000',
          utm_srid: 32642,
        },
      ])
      .mockResolvedValueOnce([
        {
          checkpoint_id: 'START',
          sequence: 0,
          longitude: 66.8,
          latitude: 25,
          progress_m: 0,
        },
        {
          checkpoint_id: 'CP1',
          sequence: 1,
          longitude: 66.81,
          latitude: 25,
          progress_m: 5_000,
        },
        {
          checkpoint_id: 'FINISH',
          sequence: 2,
          longitude: 66.82,
          latitude: 25,
          progress_m: 7_000,
        },
      ]);
    const service = new TrackGeometryService({
      query,
    } as unknown as DataSource);

    await service.getTrackRoute(1);

    expect(query).toHaveBeenNthCalledWith(1, expect.any(String), [1, 7_000]);
  });

  it('uses a configurable checkpoint spacing', async () => {
    process.env.CHECKPOINT_SPACING_M = '4000';
    query
      .mockResolvedValueOnce([
        {
          id: 1,
          name: 'Test stage',
          centerline: { type: 'LineString', coordinates: [] },
          corridor: null,
          boundary: null,
          route_length_m: '10000',
          stage_length_m: '10000',
          utm_srid: 32642,
        },
      ])
      .mockResolvedValueOnce([
        {
          checkpoint_id: 'START',
          sequence: 0,
          longitude: 66.8,
          latitude: 25,
          progress_m: 0,
        },
        {
          checkpoint_id: 'CP1',
          sequence: 1,
          longitude: 66.81,
          latitude: 25,
          progress_m: 4000,
        },
        {
          checkpoint_id: 'CP2',
          sequence: 2,
          longitude: 66.82,
          latitude: 25,
          progress_m: 8000,
        },
        {
          checkpoint_id: 'FINISH',
          sequence: 3,
          longitude: 66.83,
          latitude: 25,
          progress_m: 10000,
        },
      ]);
    const service = new TrackGeometryService({
      query,
    } as unknown as DataSource);

    await service.getTrackRoute(1);

    expect(JSON.parse(query.mock.calls[1][1][2])).toEqual([
      { checkpoint_id: 'START', sequence: 0, progress_m: 0 },
      { checkpoint_id: 'CP1', sequence: 1, progress_m: 4000 },
      { checkpoint_id: 'CP2', sequence: 2, progress_m: 8000 },
      { checkpoint_id: 'FINISH', sequence: 3, progress_m: 10000 },
    ]);
  });

  it('rejects a missing or zero-length route', async () => {
    query.mockResolvedValue([]);
    const service = new TrackGeometryService({
      query,
    } as unknown as DataSource);

    await expect(service.getTrackRoute(77)).rejects.toThrow(NotFoundException);
  });

  it('locates telemetry in the same projected metric used for route length', async () => {
    query.mockResolvedValue([{ progress_m: '3456.5' }]);
    const service = new TrackGeometryService({
      query,
    } as unknown as DataSource);

    await expect(service.getProgressMeters(1, 25, 66)).resolves.toBe(3456.5);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('ST_LineLocatePoint'),
      [1, null, 66, 25],
    );
    expect(query.mock.calls[0][0]).toContain('ST_Transform');
  });
});
