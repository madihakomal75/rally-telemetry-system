import React from 'react';
import { render, screen } from '@testing-library/react';
import App from './App';

jest.mock('./components/Map/MapContainer', () => ({
  MapComponent: () => 'mock map',
}));

test('renders the map application shell', () => {
  render(<App />);
  expect(screen.getByText('mock map')).toBeInTheDocument();
});
