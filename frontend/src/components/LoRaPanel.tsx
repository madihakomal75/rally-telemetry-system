import React, { useEffect, useState } from 'react';
import { useVehicleStore } from '../store/vehicleStore';
import './RaceDashboard.css';

const CHANNEL_STATS_STALE_MS = 6_000;
const MAX_DUTY_COUNTDOWN_S = 86_400;

export const LoRaPanel: React.FC = () => {
  const channelStats = useVehicleStore((state) => state.channelStats);
  const [currentTime, setCurrentTime] = useState(Date.now());
  const [isPanelExpanded, setIsPanelExpanded] = useState(true);
  const [areDetailsExpanded, setAreDetailsExpanded] = useState(false);
  const isChannelStatsStale = !channelStats
    || currentTime - channelStats.receivedAt >= CHANNEL_STATS_STALE_MS;
  const channelVehicles = channelStats ? Object.values(channelStats.vehicles) : [];
  const fleetTotals = channelVehicles.reduce(
    (totals, vehicle) => ({
      sent: totals.sent + vehicle.sent,
      dropped: totals.dropped + vehicle.dropped,
      collided: totals.collided + vehicle.collided,
      notSent: totals.notSent + vehicle.notSent,
    }),
    { sent: 0, dropped: 0, collided: 0, notSent: 0 },
  );
  const resolvedFleetOutcomes = fleetTotals.sent
    + fleetTotals.dropped
    + fleetTotals.collided
    + fleetTotals.notSent;
  const fleetCollisionPercentage = resolvedFleetOutcomes
    ? (fleetTotals.collided / resolvedFleetOutcomes) * 100
    : 0;

  useEffect(() => {
    const timer = window.setInterval(() => setCurrentTime(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <aside className="lora-side-panel" aria-label="LoRa channel statistics">
      <section
        className={`race-dashboard__lora${isChannelStatsStale ? ' is-stale' : ''}`}
        data-testid="lora-panel"
      >
        <header className="race-dashboard__lora-header">
          <div>
            <p className="race-dashboard__eyebrow">CHANNEL</p>
            <h2>LoRa performance</h2>
          </div>
          <div className="race-dashboard__lora-mode">
            <span>Access: <strong>{channelStats?.access ?? '—'}</strong></span>
            <span>
              Collisions: <strong>{channelStats ? (channelStats.collisionsEnabled ? 'ON' : 'OFF') : '—'}</strong>
            </span>
            <span className="race-dashboard__lora-freshness" role="status">
              {isChannelStatsStale ? 'STALE' : 'LIVE'}
            </span>
            <button
              className="lora-side-panel__toggle"
              type="button"
              aria-expanded={isPanelExpanded}
              aria-controls="lora-panel-content"
              onClick={() => setIsPanelExpanded((expanded) => !expanded)}
            >
              {isPanelExpanded ? 'Hide LoRa panel' : 'Show LoRa panel'}
            </button>
          </div>
        </header>

        <div id="lora-panel-content" hidden={!isPanelExpanded}>
          <div className="race-dashboard__lora-summary" aria-label="Fleet summary">
            <div><span>Fleet sent</span><strong>{fleetTotals.sent}</strong></div>
            <div><span>Fleet dropped</span><strong>{fleetTotals.dropped}</strong></div>
            <div><span>Fleet collided</span><strong>{fleetTotals.collided}</strong></div>
            <div>
              <span>Collision %</span>
              <strong>{fleetCollisionPercentage.toFixed(1)}%</strong>
            </div>
          </div>

          <div className="race-dashboard__lora-details-toggle">
            <span>Vehicle details</span>
            <button
              type="button"
              aria-expanded={areDetailsExpanded}
              aria-controls={areDetailsExpanded ? 'lora-vehicle-details' : 'lora-vehicle-compact'}
              onClick={() => setAreDetailsExpanded((expanded) => !expanded)}
            >
              {areDetailsExpanded ? 'Collapse' : 'Expand'}
            </button>
          </div>

          {!areDetailsExpanded ? (
            <div
              className="race-dashboard__lora-vehicles is-compact"
              id="lora-vehicle-compact"
            >
              {channelVehicles.length > 0 && (
                <div className="race-dashboard__lora-compact-heading" aria-hidden="true">
                  <span>Vehicle</span><span>SF</span><span>Sent</span>
                  <span>Drop</span><span>Collided</span><span>Rate</span>
                </div>
              )}
              {channelVehicles.map((vehicle) => {
                const resolvedOutcomes = vehicle.sent
                  + vehicle.dropped
                  + vehicle.collided
                  + vehicle.notSent;
                const collisionPercentage = resolvedOutcomes
                  ? (vehicle.collided / resolvedOutcomes) * 100
                  : 0;

                return (
                  <div
                    className="race-dashboard__lora-compact-row"
                    key={vehicle.vehicleId}
                    aria-label={`${vehicle.vehicleId}: SF ${vehicle.sf}, sent ${vehicle.sent}, dropped ${vehicle.dropped}, collided ${vehicle.collided}, collision rate ${collisionPercentage.toFixed(1)}%`}
                  >
                    <strong>{vehicle.vehicleId}</strong>
                    <span>{vehicle.sf}</span>
                    <span>{vehicle.sent}</span>
                    <span>{vehicle.dropped}</span>
                    <span>{vehicle.collided}</span>
                    <span>{collisionPercentage.toFixed(1)}%</span>
                  </div>
                );
              })}
              {channelVehicles.length === 0 && (
                <p className="race-dashboard__lora-empty" role="status">
                  Waiting for channel statistics...
                </p>
              )}
            </div>
          ) : (
            <div className="race-dashboard__lora-vehicles is-detailed" id="lora-vehicle-details">
              {channelVehicles.map((vehicle) => {
                const elapsedSeconds = channelStats
                  ? Math.max(0, (currentTime - channelStats.receivedAt) / 1000)
                  : 0;
                const intervalMax = vehicle.dutyCycle > 0
                  ? vehicle.airtimeMs / 1000 / vehicle.dutyCycle
                  : vehicle.nextTxInS;
                const countdownMax = Math.min(
                  MAX_DUTY_COUNTDOWN_S,
                  Math.max(1, intervalMax),
                );
                const countdown = Math.min(
                  countdownMax,
                  Math.max(0, vehicle.nextTxInS - elapsedSeconds),
                );
                const resolvedOutcomes = vehicle.sent
                  + vehicle.dropped
                  + vehicle.collided
                  + vehicle.notSent;
                const collisionPercentage = resolvedOutcomes
                  ? (vehicle.collided / resolvedOutcomes) * 100
                  : 0;

                return (
                  <article className="race-dashboard__lora-vehicle" key={vehicle.vehicleId}>
                    <header>
                      <h3>{vehicle.vehicleId}</h3>
                      <span>SF {vehicle.sf}</span>
                    </header>
                    <div className="race-dashboard__lora-airtime">
                      <span>Airtime</span>
                      <strong>{vehicle.airtimeMs.toFixed(2)} ms</strong>
                    </div>
                    <div className="race-dashboard__duty-cycle">
                      <div className="race-dashboard__duty-cycle-label">
                        <span>Duty-cycle countdown</span>
                        <strong>{countdown.toFixed(1)} s</strong>
                      </div>
                      <div
                        className="race-dashboard__duty-cycle-meter"
                        role="meter"
                        aria-label={`${vehicle.vehicleId} duty-cycle countdown`}
                        aria-valuemin={0}
                        aria-valuemax={countdownMax}
                        aria-valuenow={countdown}
                      >
                        <span style={{ width: `${(countdown / countdownMax) * 100}%` }} />
                      </div>
                    </div>
                    <dl className="race-dashboard__lora-counters">
                      <div><dt>Sent</dt><dd>{vehicle.sent}</dd></div>
                      <div><dt>Dropped</dt><dd>{vehicle.dropped}</dd></div>
                      <div><dt>Collided</dt><dd>{vehicle.collided}</dd></div>
                      <div><dt>Not sent</dt><dd>{vehicle.notSent}</dd></div>
                      <div className="is-collision-rate">
                        <dt>Collision rate</dt>
                        <dd>{collisionPercentage.toFixed(1)}%</dd>
                      </div>
                    </dl>
                  </article>
                );
              })}
              {channelVehicles.length === 0 && (
                <p className="race-dashboard__lora-empty" role="status">
                  Waiting for channel statistics...
                </p>
              )}
            </div>
          )}
        </div>
      </section>
    </aside>
  );
};
