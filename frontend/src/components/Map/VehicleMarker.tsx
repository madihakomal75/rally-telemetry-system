// src/components/Map/VehicleMarker.tsx
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Marker, Popup } from 'react-leaflet';
import L from 'leaflet';
import { VehicleState } from '../../types/telemetry';
import { useVehicleStore } from '../../store/vehicleStore';

interface VehicleMarkerProps {
  vehicle: VehicleState;
  isFinished?: boolean;
  finishOffset?: number;
}

// Custom vehicle icon using SVG or DivIcon
export const VehicleMarker: React.FC<VehicleMarkerProps> = ({
  vehicle,
  isFinished = false,
  finishOffset = 0,
}) => {
  const channelStats = useVehicleStore(
    (state) => state.channelStats?.vehicles[vehicle.vehicle_id],
  );
  const [currentPos, setCurrentPos] = useState({
    lat: vehicle.latitude,
    lng: vehicle.longitude,
  });
  const wasFinishedRef = useRef(false);

  // Smooth position update & dead reckoning fallback
  useEffect(() => {
    if (isFinished && wasFinishedRef.current) return;
    setCurrentPos({ lat: vehicle.latitude, lng: vehicle.longitude });
    wasFinishedRef.current = isFinished;
  }, [vehicle.latitude, vehicle.longitude, vehicle.timestamp, isFinished]);

  const vehicleIcon = useMemo(() => {
    const color = vehicle.is_on_track === false ? '#ff1744' : '#ff5722';
    const finishFlag = isFinished
      ? `<span class="vehicle-marker__finish-flag" style="top:${-10 + finishOffset * 16}px">FINISHED</span>`
      : '';
    return L.divIcon({
      className: 'custom-vehicle-marker',
      html: `<div style="position:relative;width:34px;height:34px;animation:none;"><div style="width:34px;height:34px;opacity:${isFinished ? 0.45 : 1};transform:rotate(${vehicle.heading}deg);transform-origin:center;"><svg width="34" height="34" viewBox="0 0 34 34" aria-hidden="true"><path d="M12 3h10l4 9 3 3v14a2 2 0 0 1-2 2h-3v-4H10v4H7a2 2 0 0 1-2-2V15l3-3 4-9Z" fill="${color}" stroke="#fff" stroke-width="2" stroke-linejoin="round"/><path d="M12 13h10v6H12z" fill="#7c2d12" stroke="#fff" stroke-width="1"/></svg></div>${finishFlag}</div>`,
      iconSize: [34, 34],
      iconAnchor: [17, 17],
    });
  }, [finishOffset, isFinished, vehicle.heading, vehicle.is_on_track]);

  const collisionOutcomes = channelStats
    ? channelStats.sent + channelStats.dropped + channelStats.collided + channelStats.notSent
    : 0;
  const collisionRate = channelStats
    ? `${(collisionOutcomes ? (channelStats.collided / collisionOutcomes) * 100 : 0).toFixed(1)}%`
    : 'n/a';

  return (
    <Marker position={[currentPos.lat, currentPos.lng]} icon={vehicleIcon}>
      <Popup>
        <div style={{ fontFamily: 'sans-serif', fontSize: '12px' }}>
          <b>Vehicle ID:</b> {vehicle.vehicle_id} <br />
          <b>Speed:</b> {vehicle.speed.toFixed(1)} km/h <br />
          <b>Heading:</b> {vehicle.heading}° <br />
          <b>Status:</b> <span style={{ color: vehicle.status === 'ACTIVE' ? 'green' : 'orange' }}>{vehicle.status}</span> <br />
          <b>Track:</b> {vehicle.is_on_track === false ? 'OFF-TRACK' : 'ON-TRACK'} <br />
          <b>Link loss:</b> {vehicle.packet_loss_pct}% <br />
          <b>Collision rate:</b> {collisionRate}
        </div>
      </Popup>
    </Marker>
  );
};