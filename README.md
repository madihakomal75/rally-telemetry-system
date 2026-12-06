# Rally Telemetry System

## Virtual checkpoints (simulation-only)

The leaderboard derives virtual start, midpoint, and finish checkpoints from
the active track centerline at fractions 0, 0.5, and 1.0. Checkpoint crossing
uses projected route progress with a time-scaled jump bound; a 50 m point-radius
check is the fallback. `MAX_SPEED_MPS` configures the bound's base speed
(default 40 m/s, multiplied by 1.5). These checkpoints are generated for
simulation and are not persisted as track checkpoint records.

## Assumptions

- The default penalty is 1 second per second off-track. This is assumed, not
  from regulations; `PENALTY_SEC_PER_SEC_OFF` can override it.
- The simulator applies independent Gaussian coordinate noise with
  `sigma = 0.00004` degrees to latitude and longitude (about 4 m around the
  current route latitude).
- Geofence corridor width defaults to 50 m unless the imported track provides
  `corridor_width_meters`.
- A 1% duty cycle is an EU-oriented simulation assumption, not a verified
  regulatory claim. The simulator enforces a per-vehicle minimum send interval
  of airtime divided by duty cycle. `--duty-cycle 0` disables the interval;
  transport latency remains airtime plus jitter and excludes the duty-cycle gap.
- By default, packet loss is `1 - PDR` from the simulator's spreading-factor
  distance tables, using the Haversine distance to the nearest assumed gateway.
  Gateways are placed along the route centerline at 5 km spacing by default.
  `--drop-rate` replaces that model; the two loss sources are not compounded.
  Distances below 650 m assume PDR 1.0, and distances beyond the table's last
  breakpoint assume PDR 0. Gateway placement is an assumption, not a real
  deployment; `--gateway-lat` and `--gateway-lon` together override it with one
  gateway.
- The optional `offtrack` scenario offsets CAR_102 from 15 seconds through,
  but not including, 105 seconds of simulator wall-clock time.

## Run the demo

Start PostgreSQL and Redis first, and make sure track ID 1 is loaded in the
database. In the first PowerShell terminal, from the repository root, create a
local backend environment file if needed, configure its database settings, and
start the backend:

```powershell
if (-not (Test-Path backend\.env)) { Copy-Item backend\.env.example backend\.env }
Set-Location backend
npm install # first run only
npm run start:dev
```

In a second terminal, from the repository root, run three cars for five
minutes with SF7, a 1% duty cycle, and the CAR_102 off-track scenario:

```powershell
Set-Location simulator
python main.py --vehicles 3 --sf 7 --duty-cycle 0.01 --scenario offtrack --duration 300 --stage-length-m 6000 --stagger-s 10
```

In a third terminal, start the dashboard:

```powershell
Set-Location frontend
npm install # first run only
npm start
```

Open the dashboard at <http://localhost:3001>.

## Importing a track

With PostgreSQL/PostGIS and Redis running and database settings in
`backend/.env`, run `python simulator/load_track_to_db.py` from the repository
root. The importer defaults to the Hub route; pass
`--track simulator/tracks/rally_stage.geojson` to select the existing route.
It replaces the `tracks` table contents, creates both the configured-width
geography corridor and its 1 m UTM simplification, deletes `leaderboard:*`
Redis keys, and notifies the backend to clear in-memory race state.
