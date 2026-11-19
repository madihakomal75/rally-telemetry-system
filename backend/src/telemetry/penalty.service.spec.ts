import { PenaltyService } from './penalty.service';

describe('PenaltyService', () => {
  const savedDebounceSec = process.env.DEBOUNCE_SEC;
  const savedPenaltyRate = process.env.PENALTY_SEC_PER_SEC_OFF;

  const createService = (
    debounceSec = '2',
    penaltyRate = '1',
  ): PenaltyService => {
    process.env.DEBOUNCE_SEC = debounceSec;
    process.env.PENALTY_SEC_PER_SEC_OFF = penaltyRate;
    return new PenaltyService();
  };

  afterAll(() => {
    if (savedDebounceSec === undefined) {
      delete process.env.DEBOUNCE_SEC;
    } else {
      process.env.DEBOUNCE_SEC = savedDebounceSec;
    }
    if (savedPenaltyRate === undefined) {
      delete process.env.PENALTY_SEC_PER_SEC_OFF;
    } else {
      process.env.PENALTY_SEC_PER_SEC_OFF = savedPenaltyRate;
    }
  });

  it('starts a violation after the configured duration despite sparse updates', () => {
    const service = createService();

    expect(service.processPoint('CAR_101', 1000, false)).toBeNull();
    expect(service.processPoint('CAR_101', 5500, false)).toEqual({
      event: 'geofence:violation',
      payload: {
        vehicleId: 'CAR_101',
        offTrackStartedAt: 1000,
        detectedAt: 5500,
      },
    });
  });

  it('resets the debounce timer when an on-track point arrives', () => {
    const service = createService();

    expect(service.processPoint('CAR_101', 1000, false)).toBeNull();
    expect(service.processPoint('CAR_101', 2500, true)).toBeNull();
    expect(service.processPoint('CAR_101', 4000, false)).toBeNull();
    expect(service.processPoint('CAR_101', 6000, false)).toMatchObject({
      event: 'geofence:violation',
      payload: { offTrackStartedAt: 4000, detectedAt: 6000 },
    });
  });

  it('calculates duration and accumulated penalty using configured values', () => {
    const service = createService('2', '1.5');

    service.processPoint('CAR_102', 1000, false);
    const violation = service.processPoint('CAR_102', 3000, false);
    expect(violation).toMatchObject({
      event: 'geofence:violation',
      payload: { offTrackStartedAt: 1000 },
    });

    const cleared = service.processPoint('CAR_102', 8000, true);
    expect(cleared).toEqual({
      event: 'geofence:cleared',
      payload: {
        vehicleId: 'CAR_102',
        offTrackStartedAt: 1000,
        clearedAt: 8000,
        offTrackSeconds: 7,
        accumulatedOffTrackSeconds: 7,
        penaltySeconds: 10.5,
        totalPenaltySeconds: 10.5,
      },
    });
  });

  it('ignores stale and duplicate timestamps without advancing the streak', () => {
    const service = createService();

    expect(service.processPoint('CAR_103', 1000, true)).toBeNull();
    expect(service.processPoint('CAR_103', 2000, false)).toBeNull();
    expect(service.processPoint('CAR_103', 1500, false)).toBeNull();
    expect(service.processPoint('CAR_103', 2000, false)).toBeNull();
    expect(service.processPoint('CAR_103', 3000, false)).toBeNull();
    expect(service.processPoint('CAR_103', 4000, false)).toMatchObject({
      event: 'geofence:violation',
      payload: { offTrackStartedAt: 2000, detectedAt: 4000 },
    });
  });
});
