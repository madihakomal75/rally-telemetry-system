// src/App.tsx
import React from 'react';
import { MapComponent } from './components/Map/MapContainer';
import 'leaflet/dist/leaflet.css';

function App() {
  return (
    <div style={{ width: '100vw', height: '100vh', margin: 0, padding: 0 }}>
      <MapComponent />
    </div>
  );
}

export default App;