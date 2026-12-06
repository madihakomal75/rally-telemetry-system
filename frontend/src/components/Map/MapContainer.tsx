// src/components/Map/MapContainer.tsx
import React, { useEffect, useState } from 'react';
import { MapContainer as LeafletMap, TileLayer } from 'react-leaflet';
import TrackLayer from './TrackLayer';
import { VehicleMarker } from './VehicleMarker';
import { useVehicleStore } from '../../store/vehicleStore';
import { useTelemetrySocket } from '../../hooks/useTelemetrySocket';
import { RaceOverlay } from './RaceOverlay';
import { LoRaPanel } from '../LoRaPanel';
import 'leaflet/dist/leaflet.css';

export const MapComponent: React.FC = () => {
  useTelemetrySocket();
  const vehicles = useVehicleStore((state) => state.vehicles);
  const violations = useVehicleStore((state) => state.violations);
  const leaderboard = useVehicleStore((state) => state.leaderboard);
  const finishedOffsets = new Map<string, number>(
    leaderboard
      .filter((entry) => entry.checkpointsCompleted === 3)
      .map((entry, index): [string, number] => [entry.vehicleId, index]),
  );
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const defaultCenter: [number, number] = [-18.75, 26.44];

  return (
    <div style={{ width: '100vw', height: '100vh', position: 'relative' }}>
      <LeafletMap
        center={defaultCenter}
        zoom={13}
        style={{ width: '100%', height: '100%' }}
        zoomControl={false}
      >
        {/* Esri World Topo Map: Clean English labels, topographic terrain, 100% free */}
        <TileLayer
          attribution='Tiles &copy; Esri &mdash; Esri, DeLorme, NAVTEQ, TomTom, Intermap, iPC, USGS, FAO, NPS, NRCAN, GeoBase, IGN, Kadaster NL, Ordnance Survey, Esri Japan, METI, Esri China (Hong Kong), and the GIS User Community'
          url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}"
          maxZoom={18}
        />

        {/* GeoJSON Track and Checkpoints Layer */}
        <TrackLayer />

        {Object.values(vehicles).map((vehicle) => (
          <VehicleMarker
            key={vehicle.vehicle_id}
            vehicle={vehicle}
            isFinished={finishedOffsets.has(vehicle.vehicle_id)}
            finishOffset={finishedOffsets.get(vehicle.vehicle_id) ?? 0}
          />
        ))}
      </LeafletMap>
      <RaceOverlay violations={violations} leaderboard={leaderboard} now={now} />
      <LoRaPanel />
    </div>
  );
};