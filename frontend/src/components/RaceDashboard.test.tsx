import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { RaceDashboard } from './RaceDashboard';
import { useTelemetryStream, TelemetryData } from '../services/telemetrySocket';
import { ChannelStatsState, useVehicleStore } from '../store/vehicleStore';

jest.mock('../services/telemetrySocket', () => ({
  useTelemetryStream: jest.fn(),
}));

jest.mock('mapbox-gl', () => {
  class MockMap {
    constructor(_options: unknown) {}
    on(_event: string, _handler: () => void) { return this; }
    off(_event: string, _handler: () => void) { return this; }
    addControl(_control: unknown, _position: string) {}
    addSource(_id: string, _source: unknown) {}
    addLayer(_layer: unknown) {}
    fitBounds(_bounds: unknown, _options: unknown) {}
    getLayer(_id: string): undefined { return undefined; }
    getSource(_id: string): undefined { return undefined; }
    isStyleLoaded(): boolean { return true; }
    remove() {}
    resize() {}
  }

  class MockBounds {
    extend(_coordinates: [number, number]) { return this; }
  }

  class MockPopup {
    constructor(_options: unknown) {}
    setDOMContent(_content: HTMLElement) { return this; }
  }

  class MockMarker {
    private coordinates: [number, number] = [0, 0];
    private popup: MockPopup | null = null;
    private mockElement: HTMLElement;

    constructor(element: HTMLElement) {
      this.mockElement = element;
    }
    addTo(_map: MockMap) {
      globalThis.document.body.append(this.mockElement);
      return this;
    }
    getElement() { return this.mockElement; }
    getLngLat() {
      return { lng: this.coordinates[0], lat: this.coordinates[1] };
    }
    getPopup() { return this.popup; }
    remove() { this.mockElement.remove(); }
    setLngLat(coordinates: [number, number]) {
      this.coordinates = coordinates;
      return this;
    }
    setPopup(popup: MockPopup) {
      this.popup = popup;
      return this;
    }
  }

  return {
    Map: MockMap,
    LngLatBounds: MockBounds,
    Marker: MockMarker,
    NavigationControl: class {},
    Popup: MockPopup,
  };
});

const mockUseTelemetryStream = jest.mocked(useTelemetryStream);

const channelStats: ChannelStatsState = {
  access: 'random',
  collisionsEnabled: true,
  receivedAt: 10_000,
  vehicles: {
    CAR_101: {
      vehicleId: 'CAR_101',
      sf: 7,
      airtimeMs: 56.58,
      dutyCycle: 0.01,
      nextTxInS: 1.5,
      sent: 10,
      dropped: 1,
      collided: 2,
      notSent: 0,
    },
    CAR_102: {
      vehicleId: 'CAR_102',
      sf: 12,
      airtimeMs: 1482.752,
      dutyCycle: 0.01,
      nextTxInS: 0,
      sent: 0,
      dropped: 0,
      collided: 0,
      notSent: 0,
    },
  },
};

const makeTelemetry = (
  latitude: number,
  longitude: number,
  isOnTrack = true,
): TelemetryData => ({
  vehicleId: 'CAR_101',
  latitude,
  longitude,
  altitude: 0,
  speedKmh: 50,
  heading: 90,
  rssi: -90,
  snr: 5,
  timestamp: Date.now(),
  is_on_track: isOnTrack,
});

describe('RaceDashboard LoRa panel and markers', () => {
  beforeEach(() => {
    mockUseTelemetryStream.mockReturnValue({
      vehicles: {},
      history: {},
      isConnected: true,
      totalPackets: 0,
    });
    useVehicleStore.setState({ channelStats: null, leaderboard: [] });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('renders channel mode, radio metrics, counters, and resolved collision percentage', () => {
    useVehicleStore.setState({ channelStats });
    render(<RaceDashboard />);

    expect(screen.getByText('Access:')).toHaveTextContent('random');
    expect(screen.getByText('Collisions:')).toHaveTextContent('ON');
    expect(screen.getByText('Fleet sent').parentElement).toHaveTextContent('10');
    expect(screen.getByText('Fleet dropped').parentElement).toHaveTextContent('1');
    expect(screen.getByText('Fleet collided').parentElement).toHaveTextContent('2');
    expect(screen.getByText('Collision %').parentElement).toHaveTextContent('15.4%');
    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
    expect(screen.getByText('SF 7')).toBeInTheDocument();
    expect(screen.getByText('56.58 ms')).toBeInTheDocument();
    expect(screen.getAllByText('10')).toHaveLength(2);
    expect(screen.getAllByText('15.4%')).toHaveLength(2);
    expect(screen.getByText('0.0%')).toBeInTheDocument();
  });

  it('bounds duty-cycle countdown values to the meter maximum', () => {
    useVehicleStore.setState({
      channelStats: {
        ...channelStats,
        receivedAt: Date.now(),
        vehicles: {
          CAR_101: {
            ...channelStats.vehicles.CAR_101,
            airtimeMs: 1_000,
            dutyCycle: 0.5,
            nextTxInS: 86_400,
          },
        },
      },
    });
    render(<RaceDashboard />);

    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
    const meter = screen.getByRole('meter', { name: 'CAR_101 duty-cycle countdown' });
    expect(meter).toHaveAttribute('aria-valuemax', '2');
    expect(meter).toHaveAttribute('aria-valuenow', '2');
  });

  it('keeps the LoRa panel visible by default and lets users collapse its content', () => {
    render(<RaceDashboard />);

    expect(screen.getByTestId('lora-panel')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hide LoRa panel' }));
    const showPanelButton = screen.getByRole('button', { name: 'Show LoRa panel' });
    expect(showPanelButton.closest('.race-dashboard__lora-header')).toBeInTheDocument();
    expect(document.getElementById('lora-panel-content')).toHaveAttribute('hidden');
    expect(showPanelButton).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('shows eight vehicles in compact rows by default and expands the detailed cards', () => {
    const channelVehicles = Array.from({ length: 8 }, (_, index) => ({
      ...channelStats.vehicles.CAR_101,
      vehicleId: `CAR_${101 + index}`,
    }));
    useVehicleStore.setState({
      channelStats: {
        ...channelStats,
        vehicles: Object.fromEntries(
          channelVehicles.map((vehicle) => [vehicle.vehicleId, vehicle]),
        ),
      },
    });
    const { container } = render(<RaceDashboard />);

    expect(container.querySelectorAll('.race-dashboard__lora-compact-row')).toHaveLength(8);
    expect(container.querySelectorAll('.race-dashboard__lora-vehicle')).toHaveLength(0);
    expect(container.querySelectorAll('.race-dashboard__duty-cycle-meter')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Expand' }));
    expect(container.querySelectorAll('.race-dashboard__lora-vehicle')).toHaveLength(8);
    expect(container.querySelectorAll('.race-dashboard__duty-cycle-meter')).toHaveLength(8);
  });

  it('marks channel stats stale after six seconds without an update', () => {
    jest.useFakeTimers();
    jest.setSystemTime(10_000);
    useVehicleStore.setState({
      channelStats: { ...channelStats, receivedAt: Date.now() },
    });
    render(<RaceDashboard />);

    expect(screen.getByTestId('lora-panel')).not.toHaveClass('is-stale');
    act(() => {
      jest.advanceTimersByTime(6_000);
    });

    expect(screen.getByTestId('lora-panel')).toHaveClass('is-stale');
  });

  it('pulses off-track markers and cancels pending animation frames on unmount', () => {
    let nextFrameId = 1;
    const requestFrame = jest.spyOn(window, 'requestAnimationFrame')
      .mockImplementation(() => nextFrameId++);
    const cancelFrame = jest.spyOn(window, 'cancelAnimationFrame');
    mockUseTelemetryStream.mockReturnValue({
      vehicles: { CAR_101: makeTelemetry(24.86, 67, false) },
      history: {},
      isConnected: true,
      totalPackets: 1,
    });
    const { rerender, unmount } = render(<RaceDashboard />);

    const marker = document.querySelector('.vehicle-marker.is-off-track');
    expect(marker).toBeInTheDocument();
    expect(marker?.querySelector('.vehicle-marker__body')).toHaveStyle({
      transform: 'rotate(90deg)',
    });

    mockUseTelemetryStream.mockReturnValue({
      vehicles: { CAR_101: makeTelemetry(24.861, 67.001, false) },
      history: {},
      isConnected: true,
      totalPackets: 2,
    });
    rerender(<RaceDashboard />);
    expect(requestFrame).toHaveBeenCalled();

    unmount();
    expect(cancelFrame).toHaveBeenCalledWith(nextFrameId - 1);
  });

  it('pins finished markers at the finish and renders a dimmed offset flag', () => {
    const requestFrame = jest.spyOn(window, 'requestAnimationFrame')
      .mockImplementation(() => 1);
    mockUseTelemetryStream.mockReturnValue({
      vehicles: { CAR_101: makeTelemetry(24.86, 67, false) },
      history: {},
      isConnected: true,
      totalPackets: 1,
    });
    useVehicleStore.setState({
      leaderboard: [{
        rank: 1,
        vehicleId: 'CAR_101',
        elapsedSeconds: 100,
        penaltySeconds: 0,
        totalSeconds: 100,
        checkpointsCompleted: 3,
      }],
    });
    const { rerender } = render(<RaceDashboard />);

    const marker = document.querySelector('.vehicle-marker.is-finished');
    expect(marker).toBeInTheDocument();
    expect(marker).not.toHaveClass('is-off-track');
    expect(marker?.querySelector('.vehicle-marker__body')).toHaveStyle({ opacity: '0.45' });
    expect(marker?.querySelector('.vehicle-marker__finish-flag')).toHaveTextContent('FINISHED');

    mockUseTelemetryStream.mockReturnValue({
      vehicles: { CAR_101: makeTelemetry(24.861, 67.001, false) },
      history: {},
      isConnected: true,
      totalPackets: 2,
    });
    rerender(<RaceDashboard />);
    expect(requestFrame).not.toHaveBeenCalled();
  });
});
