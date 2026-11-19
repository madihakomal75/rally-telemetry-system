// src/components/Map/TrackLayer.tsx
import React, { useEffect, useState } from 'react';
import { GeoJSON, useMap } from 'react-leaflet';
import L from 'leaflet';

const API_URL = process.env.REACT_APP_API_URL || 'http://localhost:3000';

export const TrackLayer: React.FC = () => {
  const [centerlineData, setCenterlineData] = useState<any>(null);
  const [boundaryData, setBoundaryData] = useState<any>(null);
  const map = useMap();

  useEffect(() => {
    const controller = new AbortController();
    const setCenterline = (data: any) => {
      setCenterlineData(data);
      const bounds = L.geoJSON(data).getBounds();
      if (bounds.isValid()) {
        map.fitBounds(bounds, { padding: [30, 30] });
      }
    };

    const loadTrack = async () => {
      try {
        const response = await fetch(`${API_URL}/api/v1/geofence/track/1`, {
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`Geofence request failed: ${response.status}`);
        }
        const data = await response.json();
        if (!data.centerline || !data.boundary) {
          throw new Error('Geofence API response did not contain track geometry');
        }
        setCenterline(data.centerline);
        setBoundaryData(data.boundary);
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        console.error('Failed to load rally stage from the geofence API:', error);
        try {
          const response = await fetch('/assets/rally_stage.geojson', {
            signal: controller.signal,
          });
          if (!response.ok) {
            throw new Error(`Route GeoJSON request failed: ${response.status}`);
          }
          setCenterline(await response.json());
        } catch (fallbackError: unknown) {
          if (!controller.signal.aborted) {
            console.error('Failed to load rally stage GeoJSON fallback:', fallbackError);
          }
        }
      }
    };

    void loadTrack();

    return () => controller.abort();
  }, [map]);

  const onEachFeature = (feature: any, layer: L.Layer) => {
    if (feature.properties && feature.properties.name) {
      layer.bindPopup(`<b>${feature.properties.name}</b>`);
    } else if (feature.properties && feature.properties.track_name) {
      layer.bindPopup(`<b>${feature.properties.track_name}</b><br/>${feature.properties.description}`);
    }
  };

  const geoJsonStyle = (feature: any) => {
    if (feature.geometry.type === 'LineString') {
      return {
        color: '#ff5722', // Rally orange track line
        weight: 4,
        opacity: 0.8,
      };
    }
    return {
      color: '#3f51b5',
      radius: 6,
      fillColor: '#3f51b5',
      fillOpacity: 1,
    };
  };

  return (
    <>
      {boundaryData && (
        <GeoJSON
          data={boundaryData}
          style={{
            color: '#03a9f4',
            weight: 2,
            fillColor: '#03a9f4',
            fillOpacity: 0.18,
          }}
        />
      )}
      {centerlineData && (
        <GeoJSON
          data={centerlineData}
          style={geoJsonStyle}
          onEachFeature={onEachFeature}
        />
      )}
    </>
  );
};

export default TrackLayer;