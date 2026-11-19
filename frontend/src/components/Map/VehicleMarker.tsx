// src/components/Map/VehicleMarker.tsx
import React, { useEffect, useMemo, useState } from 'react';
import { Marker, Popup } from 'react-leaflet';
import L from 'leaflet';
import { VehicleState } from '../../types/telemetry';

interface VehicleMarkerProps {
  vehicle: VehicleState;
}

// Custom vehicle icon using SVG or DivIcon
export const VehicleMarker: React.FC<VehicleMarkerProps> = ({ vehicle }) => {
  const [currentPos, setCurrentPos] = useState({
    lat: vehicle.latitude,
    lng: vehicle.longitude,
  });

  // Smooth position update & dead reckoning fallback
  useEffect(() => {
    setCurrentPos({ lat: vehicle.latitude, lng: vehicle.longitude });
  }, [vehicle.latitude, vehicle.longitude, vehicle.timestamp]);

  const vehicleIcon = useMemo(() => {
    const color = vehicle.is_on_track === false ? '#ff1744' : '#ff5722';
    return L.divIcon({
      className: 'custom-vehicle-marker',
      html: `<div style="background-color: ${color}; width: 14px; height: 14px; border-radius: 50%; border: 2px solid white; box-shadow: 0 0 4px rgba(0,0,0,0.6);"></div>`,
      iconSize: [14, 14],
      iconAnchor: [7, 7],
    });
  }, [vehicle.is_on_track]);

  return (
    <Marker position={[currentPos.lat, currentPos.lng]} icon={vehicleIcon}>
      <Popup>
        <div style={{ fontFamily: 'sans-serif', fontSize: '12px' }}>
          <b>Vehicle ID:</b> {vehicle.vehicle_id} <br />
          <b>Speed:</b> {vehicle.speed.toFixed(1)} km/h <br />
          <b>Heading:</b> {vehicle.heading}° <br />
          <b>Status:</b> <span style={{ color: vehicle.status === 'ACTIVE' ? 'green' : 'orange' }}>{vehicle.status}</span> <br />
          <b>Track:</b> {vehicle.is_on_track === false ? 'OFF-TRACK' : 'ON-TRACK'} <br />
          <b>Packet Loss:</b> {vehicle.packet_loss_pct}%
        </div>
      </Popup>
    </Marker>
  );
};