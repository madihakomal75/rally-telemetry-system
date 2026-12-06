import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { ChannelStatsState, useVehicleStore } from '../../store/vehicleStore';
import { VehicleState } from '../../types/telemetry';
import { VehicleMarker } from './VehicleMarker';

jest.mock('react-leaflet', () => {
  const ReactModule = require('react');
  return {
    Marker: ({
      children,
      icon,
    }: {
      children: React.ReactNode;
      icon: { options: { html: string } };
    }) => ReactModule.createElement(
      'div',
      { 'data-testid': 'marker', 'data-icon-html': icon.options.html },
      children,
    ),
    Popup: ({ children }: { children: React.ReactNode }) =>
      ReactModule.createElement('div', null, children),
  };
});

const vehicle: VehicleState = {
  vehicle_id: 'CAR_101',
  timestamp: 1_000,
  latitude: 24.86,
  longitude: 67,
  speed: 50,
  heading: 45,
  status: 'ACTIVE',
  packet_loss_pct: 12.5,
  last_received_at: 1_000,
};

const channelStats: ChannelStatsState = {
  access: 'random',
  collisionsEnabled: true,
  receivedAt: 1_000,
  vehicles: {
    CAR_101: {
      vehicleId: 'CAR_101',
      sf: 7,
      airtimeMs: 56.58,
      dutyCycle: 0.01,
      nextTxInS: 1,
      sent: 10,
      dropped: 1,
      collided: 2,
      notSent: 0,
    },
  },
};

describe('VehicleMarker', () => {
  afterEach(() => {
    act(() => useVehicleStore.setState({ channelStats: null }));
  });

  it('renders a heading-rotated car marker and current link and collision rates', () => {
    useVehicleStore.setState({ channelStats });
    render(<VehicleMarker vehicle={vehicle} />);

    expect(screen.getByTestId('marker').getAttribute('data-icon-html'))
      .toContain('rotate(45deg)');
    expect(screen.getByTestId('marker').getAttribute('data-icon-html'))
      .toContain('<svg');
    expect(screen.getByText('Link loss:').parentElement).toHaveTextContent('12.5%');
    expect(screen.getByText('Collision rate:').parentElement).toHaveTextContent('15.4%');
    expect(screen.queryByText('Packet Loss:')).not.toBeInTheDocument();
  });

  it('shows n/a when channel stats for the vehicle are absent', () => {
    render(<VehicleMarker vehicle={vehicle} />);

    expect(screen.getByText('Collision rate:').parentElement).toHaveTextContent('n/a');
  });

  it('renders a dimmed finished flag with a stacked-marker offset', () => {
    render(<VehicleMarker vehicle={vehicle} isFinished finishOffset={2} />);

    const icon = screen.getByTestId('marker').getAttribute('data-icon-html') || '';
    expect(icon).toContain('FINISHED');
    expect(icon).toContain('opacity:0.45');
    expect(icon).toContain('top:22px');
  });
});
