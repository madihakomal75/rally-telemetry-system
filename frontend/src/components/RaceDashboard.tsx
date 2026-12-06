import React, { useCallback, useEffect, useRef, useState } from 'react';
import mapboxgl from 'mapbox-gl';
import 'mapbox-gl/dist/mapbox-gl.css';
import './RaceDashboard.css';
import { useTelemetryStream, TelemetryData } from '../services/telemetrySocket';
import { Activity, Signal, Gauge, Navigation, WifiOff, Radio, Zap } from 'lucide-react';
import { LoRaPanel } from './LoRaPanel';
import { useVehicleStore } from '../store/vehicleStore';

const AIRTIME_MAP: Record<number, number> = {
  7: 0.05658,
  9: 0.18534,
  12: 1.482752,
};

const getStaleThresholdMs = (): number => {
  const envSf = Number(process.env.REACT_APP_LORA_SF);
  const sf = [7, 9, 12].includes(envSf) ? envSf : 9;
  const airtimeSec = AIRTIME_MAP[sf] || AIRTIME_MAP[9];
  const dutyCycle = 0.01;
  const minIntervalSec = airtimeSec / dutyCycle;
  return minIntervalSec * 2 * 1000;
};

const STALE_THRESHOLD_MS = getStaleThresholdMs();
const MARKER_ANIMATION_DURATION_MS = 600;

const isVehicleActive = (vehicle: TelemetryData, now: number): boolean => {
  const ageMs = now - vehicle.timestamp;
  return ageMs >= 0 && ageMs <= STALE_THRESHOLD_MS;
};

export const RaceDashboard: React.FC = () => {
  const { vehicles, history, isConnected, totalPackets } = useTelemetryStream();
  const leaderboard = useVehicleStore((state) => state.leaderboard);
  const finishedOffsets = new Map<string, number>(
    leaderboard
      .filter((entry) => entry.checkpointsCompleted === 3)
      .map((entry, index): [string, number] => [entry.vehicleId, index]),
  );
  const vehicleList = Object.values(vehicles) as TelemetryData[];
  const [currentTime, setCurrentTime] = useState(Date.now());
  const activeVehicles = vehicleList.filter((vehicle) => isVehicleActive(vehicle, currentTime));
  const averageSpeed = activeVehicles.length
    ? activeVehicles.reduce((total, vehicle) => total + vehicle.speedKmh, 0) / activeVehicles.length
    : 0;
  const averageRssi = activeVehicles.length
    ? activeVehicles.reduce((total, vehicle) => total + vehicle.rssi, 0) / activeVehicles.length
    : null;
  const signalHealth = averageRssi === null
    ? 'NO DATA'
    : averageRssi > -95
      ? 'EXCELLENT'
      : averageRssi >= -105
        ? 'GOOD'
        : 'DEGRADED';
  const signalHealthClass = signalHealth.toLowerCase().replace(' ', '-');

  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const markersRef = useRef<Record<string, mapboxgl.Marker>>({});
  const markerFramesRef = useRef<Record<string, number>>({});
  const markerTargetsRef = useRef<Record<string, [number, number]>>({});
  const finishedMarkerIdsRef = useRef(new Set<string>());
  const isUserInteractingRef = useRef(false);

  useEffect(() => {
    const timer = window.setInterval(() => setCurrentTime(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const fitVehicles = useCallback(() => {
    const map = mapRef.current;
    if (!map || vehicleList.length === 0) return;

    const bounds = new mapboxgl.LngLatBounds();
    vehicleList.forEach(({ longitude, latitude }) => {
      bounds.extend([longitude, latitude]);
    });

    map.fitBounds(bounds, {
      padding: { top: 60, bottom: 60, left: 60, right: 60 },
      maxZoom: 16,
      duration: 1000,
    });
  }, [vehicleList]);

  useEffect(() => {
    if (!mapContainerRef.current || mapRef.current) return;

    const darkStyle: mapboxgl.Style = {
      version: 8,
      sources: {
        'carto-dark': {
          type: 'raster',
          tiles: ['https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png'],
          tileSize: 256,
          attribution: '? OpenStreetMap ? CARTO',
        },
      },
      layers: [
        {
          id: 'carto-dark-layer',
          type: 'raster',
          source: 'carto-dark',
          minzoom: 0,
          maxzoom: 22,
        },
      ],
    };

    const map = new mapboxgl.Map({
      container: mapContainerRef.current,
      style: darkStyle,
      center: [67.012, 24.863],
      zoom: 13,
    });
    const markUserInteraction = () => {
      isUserInteractingRef.current = true;
    };
    map.on('dragstart', markUserInteraction);
    map.on('wheel', markUserInteraction);
    map.addControl(new mapboxgl.NavigationControl(), 'top-right');
    map.on('load', () => {
      map.resize();
    });
    mapRef.current = map;

    return () => {
      map.off('dragstart', markUserInteraction);
      map.off('wheel', markUserInteraction);
      Object.values(markersRef.current).forEach((marker) => marker.remove());
      Object.values(markerFramesRef.current).forEach((frameId) =>
        window.cancelAnimationFrame(frameId),
      );
      markerFramesRef.current = {};
      markerTargetsRef.current = {};
      finishedMarkerIdsRef.current.clear();
      markersRef.current = {};
      map.remove();
      mapRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (vehicleList.length === 0 || isUserInteractingRef.current) return;
    fitVehicles();
  }, [vehicleList, fitVehicles]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    const activeVehicleIds = ['CAR_101', 'CAR_102', 'CAR_103'] as const;
    const pathColors: Record<(typeof activeVehicleIds)[number], string> = {
      CAR_101: '#f59e0b',
      CAR_102: '#06b6d4',
      CAR_103: '#10b981',
    };

    const syncPaths = () => {
      if (!map.isStyleLoaded()) return;

      activeVehicleIds.forEach((vehicleId) => {
        const coordinates = history[vehicleId] || [];
        if (coordinates.length < 2) return;

        const sourceId = `path-${vehicleId}`;
        const layerId = `path-layer-${vehicleId}`;
        const pathData = {
          type: 'Feature' as const,
          properties: {},
          geometry: {
            type: 'LineString' as const,
            coordinates,
          },
        };
        const source = map.getSource(sourceId) as mapboxgl.GeoJSONSource | undefined;

        if (source) {
          source.setData(pathData);
        } else {
          map.addSource(sourceId, {
            type: 'geojson',
            data: pathData,
          });
        }

        if (!map.getLayer(layerId)) {
          map.addLayer({
            id: layerId,
            type: 'line',
            source: sourceId,
            layout: { 'line-join': 'round', 'line-cap': 'round' },
            paint: {
              'line-color': pathColors[vehicleId],
              'line-width': 3,
              'line-opacity': 0.85,
              'line-blur': 0.6,
            },
          });
        }
      });
    };

    if (map.isStyleLoaded()) {
      syncPaths();
    } else {
      map.on('load', syncPaths);
    }

    return () => {
      map.off('load', syncPaths);
    };
  }, [history]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    vehicleList.forEach((vehicle) => {
      const { vehicleId, longitude, latitude, heading } = vehicle;
      const finishOffset = finishedOffsets.get(vehicleId);
      const isFinished = finishOffset !== undefined;
      let marker = markersRef.current[vehicleId];
      const target: [number, number] = [longitude, latitude];

      if (!marker) {
        const element = document.createElement('div');
        element.className = 'vehicle-marker';
        const body = document.createElement('div');
        body.className = 'vehicle-marker__body';
        body.textContent = vehicleId.replace('CAR_', '');
        element.append(body);

        const popupContent = document.createElement('div');
        const vehicleLabel = document.createElement('strong');
        vehicleLabel.textContent = vehicleId;
        const speedLabel = document.createElement('div');
        speedLabel.textContent = `Speed: ${vehicle.speedKmh.toFixed(1)} km/h`;
        popupContent.append(vehicleLabel, speedLabel);

        marker = new mapboxgl.Marker(element).setPopup(
          new mapboxgl.Popup({ offset: 15 }).setDOMContent(popupContent),
        );
        marker.setLngLat([longitude, latitude]);
        marker.addTo(map);
        markersRef.current[vehicleId] = marker;
        markerTargetsRef.current[vehicleId] = target;
        if (isFinished) finishedMarkerIdsRef.current.add(vehicleId);
      } else {
        const wasFinished = finishedMarkerIdsRef.current.has(vehicleId);
        if (isFinished) {
          if (!wasFinished) {
            const previousFrame = markerFramesRef.current[vehicleId];
            if (previousFrame !== undefined) {
              window.cancelAnimationFrame(previousFrame);
              delete markerFramesRef.current[vehicleId];
            }
            marker.setLngLat(target);
            markerTargetsRef.current[vehicleId] = target;
          }
          finishedMarkerIdsRef.current.add(vehicleId);
        } else {
          finishedMarkerIdsRef.current.delete(vehicleId);
          const previousTarget = markerTargetsRef.current[vehicleId];
          if (
            !previousTarget
            || previousTarget[0] !== longitude
            || previousTarget[1] !== latitude
          ) {
            const previousFrame = markerFramesRef.current[vehicleId];
            if (previousFrame !== undefined) {
              window.cancelAnimationFrame(previousFrame);
              delete markerFramesRef.current[vehicleId];
            }

            const startPosition = marker.getLngLat();
            const start: [number, number] = [startPosition.lng, startPosition.lat];
            let startedAt: number | null = null;
            markerTargetsRef.current[vehicleId] = target;

            const animate = (frameTime: number) => {
              if (startedAt === null) startedAt = frameTime;
              const progress = Math.min(
                1,
                Math.max(0, (frameTime - startedAt) / MARKER_ANIMATION_DURATION_MS),
              );
              marker?.setLngLat([
                start[0] + (target[0] - start[0]) * progress,
                start[1] + (target[1] - start[1]) * progress,
              ]);

              if (progress < 1) {
                markerFramesRef.current[vehicleId] = window.requestAnimationFrame(animate);
              } else {
                delete markerFramesRef.current[vehicleId];
              }
            };

            markerFramesRef.current[vehicleId] = window.requestAnimationFrame(animate);
          }
        }
      }

      const element = marker.getElement();
      element.classList.toggle('is-off-track', !isFinished && vehicle.is_on_track === false);
      element.classList.toggle('is-finished', isFinished);
      const markerBody = element.querySelector<HTMLElement>('.vehicle-marker__body');
      if (markerBody) {
        markerBody.style.transform = `rotate(${heading}deg)`;
        markerBody.style.opacity = isFinished ? '0.45' : '';
      }
      let finishFlag = element.querySelector<HTMLElement>('.vehicle-marker__finish-flag');
      if (isFinished) {
        if (!finishFlag) {
          finishFlag = document.createElement('span');
          finishFlag.className = 'vehicle-marker__finish-flag';
          finishFlag.textContent = 'FINISHED';
          element.append(finishFlag);
        }
        finishFlag.style.top = `${-12 + (finishOffset ?? 0) * 16}px`;
      } else {
        finishFlag?.remove();
      }

      const popupContent = document.createElement('div');
      const vehicleLabel = document.createElement('strong');
      vehicleLabel.textContent = vehicleId;
      const speedLabel = document.createElement('div');
      speedLabel.textContent = `Speed: ${vehicle.speedKmh.toFixed(1)} km/h`;
      popupContent.append(vehicleLabel, speedLabel);
      marker.getPopup()?.setDOMContent(popupContent);
    });
  }, [finishedOffsets, vehicleList]);

  return (
    <main className="race-dashboard">
      <header className="race-dashboard__header">
        <div>
          <p className="race-dashboard__eyebrow">SUPARCO</p>
          <h1>Rally Live Telemetry</h1>
          <p>Real-Time LoRa Gateway Dashboard</p>
        </div>
        <div
          className={`race-dashboard__connection ${isConnected ? 'is-connected' : 'is-disconnected'}`}
          role="status"
          aria-live="polite"
        >
          {isConnected ? <Signal aria-hidden="true" /> : <WifiOff aria-hidden="true" />}
          <span>{isConnected ? 'LIVE GATEWAY' : 'DISCONNECTED'}</span>
        </div>
      </header>

      <section className="race-dashboard__stats" aria-label="Live telemetry statistics">
        <div className="race-dashboard__stat">
          <span className="race-dashboard__stat-label"><Radio aria-hidden="true" /> Active Vehicles</span>
          <strong>{activeVehicles.length}</strong>
        </div>
        <div className="race-dashboard__stat">
          <span className="race-dashboard__stat-label"><Gauge aria-hidden="true" /> Avg Race Speed</span>
          <strong>{averageSpeed.toFixed(1)} <small>km/h</small></strong>
        </div>
        <div className="race-dashboard__stat">
          <span className="race-dashboard__stat-label"><Zap aria-hidden="true" /> Overall Network Health</span>
          <strong className={`race-dashboard__health is-${signalHealthClass}`}>{signalHealth}</strong>
        </div>
        <div className="race-dashboard__stat">
          <span className="race-dashboard__stat-label"><Activity aria-hidden="true" /> Total Packets Received</span>
          <strong>{totalPackets.toLocaleString()}</strong>
        </div>
      </section>

      <LoRaPanel />

      <section className="race-dashboard__map-section" aria-label="Live vehicle map" style={{ position: 'relative' }}>
        <div className="race-dashboard__map" ref={mapContainerRef} />
        <button
          type="button"
          onClick={() => {
            isUserInteractingRef.current = false;
            fitVehicles();
          }}
          style={{
            position: 'absolute',
            right: '1rem',
            bottom: '1rem',
            zIndex: 2,
            border: '1px solid #334155',
            borderRadius: '8px',
            padding: '0.6rem 0.85rem',
            background: '#1e293b',
            color: '#f8fafc',
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          Recenter Map
        </button>
      </section>

      <section className="race-dashboard__vehicles" aria-label="Vehicle telemetry">
        {vehicleList.map((vehicle) => (
          <article className="race-dashboard__vehicle" key={vehicle.vehicleId}>
            <header className="race-dashboard__vehicle-header">
              <div className="race-dashboard__vehicle-title">
                <h2>{vehicle.vehicleId}</h2>
                <span className={`race-dashboard__vehicle-status ${isVehicleActive(vehicle, currentTime) ? 'is-active' : 'is-inactive'}`}>
                  {isVehicleActive(vehicle, currentTime) ? 'ACTIVE' : 'OFFLINE / LOST SIGNAL'}
                </span>
              </div>
              <time dateTime={new Date(vehicle.timestamp).toISOString()}>
                {new Date(vehicle.timestamp).toLocaleTimeString()}
              </time>
            </header>
            <dl className="race-dashboard__metrics">
              <div>
                <dt><Gauge aria-hidden="true" /> Speed</dt>
                <dd>{vehicle.speedKmh.toFixed(1)} km/h</dd>
              </div>
              <div>
                <dt><Navigation aria-hidden="true" /> Heading</dt>
                <dd>{vehicle.heading.toFixed(1)}&deg;</dd>
              </div>
              <div>
                <dt>
                  <Radio aria-hidden="true" style={{ color: vehicle.rssi > -100 ? '#f59e0b' : vehicle.rssi >= -110 ? '#06b6d4' : '#f43f5e' }} />
                  RSSI
                </dt>
                <dd>{vehicle.rssi.toFixed(1)} dBm</dd>
                <span
                  className="race-dashboard__signal-meter"
                  role="meter"
                  aria-label={`${vehicle.vehicleId} signal strength`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.max(0, Math.min(100, ((vehicle.rssi + 120) / 50) * 100))}
                >
                  <span
                    style={{
                      width: `${Math.max(0, Math.min(100, ((vehicle.rssi + 120) / 50) * 100))}%`,
                      backgroundColor: vehicle.rssi > -100 ? '#f59e0b' : vehicle.rssi >= -110 ? '#06b6d4' : '#f43f5e',
                    }}
                  />
                </span>
              </div>
              <div>
                <dt>SNR</dt>
                <dd>{vehicle.snr.toFixed(1)} dB</dd>
              </div>
            </dl>
            <p className="race-dashboard__coordinates">
              Lat: {vehicle.latitude.toFixed(6)} | Lon: {vehicle.longitude.toFixed(6)}
            </p>
          </article>
        ))}
        {vehicleList.length === 0 && (
          <p className="race-dashboard__empty" role="status">
            Waiting for incoming vehicle telemetry packets...
          </p>
        )}
      </section>
    </main>
  );
};