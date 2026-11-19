# simulator/load_track_to_db.py
import json
import psycopg2

with open("tracks/rally_stage.geojson", "r", encoding="utf-8") as f:
    geojson_data = json.load(f)

line_feature = next(
    (feat for feat in geojson_data.get("features", []) if feat["geometry"]["type"] == "LineString"),
    None
)

track_name = line_feature.get("properties", {}).get("name", "Imported Wikiloc Rally Stage")
corridor_width = float(line_feature.get("properties", {}).get("corridor_width_meters", 50))
geom_json = json.dumps(line_feature["geometry"])

conn = psycopg2.connect(
    host="localhost",
    port=5432,
    dbname="rally_telemetry",
    user="postgres",
    password="postgres"
)
cur = conn.cursor()

cur.execute("""
    CREATE TABLE IF NOT EXISTS tracks (
        id SERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL,
        centerline GEOMETRY(LineString, 4326),
        geofence_polygon GEOMETRY(Polygon, 4326)
    );
""")

cur.execute("TRUNCATE TABLE tracks RESTART IDENTITY;")

cur.execute("""
    INSERT INTO tracks (name, centerline, geofence_polygon)
    VALUES (
        %s,
        ST_Force2D(ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326)),
        ST_Buffer(
            ST_Force2D(ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326))::geography,
            %s
        )::geometry
    )
    RETURNING id, name;
""", (track_name, geom_json, geom_json, corridor_width))

inserted = cur.fetchone()
conn.commit()
print(f"Successfully loaded track into PostGIS: ID={inserted[0]}, Name={inserted[1]}")

cur.close()
conn.close()