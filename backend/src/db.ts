import pg from 'pg'

const { Pool } = pg

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://fleet:fleet@localhost:5432/fleet',
  max: 25
})

export async function initDb() {
  await pool.query(`CREATE EXTENSION IF NOT EXISTS postgis`)

  await pool.query(`
    CREATE TABLE IF NOT EXISTS zones (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      geom GEOMETRY(Polygon, 4326) NOT NULL
    );

    CREATE TABLE IF NOT EXISTS drivers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      lat DOUBLE PRECISION NOT NULL,
      lng DOUBLE PRECISION NOT NULL,
      heading DOUBLE PRECISION NOT NULL DEFAULT 0,
      speed DOUBLE PRECISION NOT NULL DEFAULT 0,
      geom GEOMETRY(Point, 4326) NOT NULL,
      zone_id TEXT REFERENCES zones(id),
      controlled_by TEXT NOT NULL DEFAULT 'sim',
      last_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS driver_locations (
      id BIGSERIAL PRIMARY KEY,
      driver_id TEXT NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
      lat DOUBLE PRECISION NOT NULL,
      lng DOUBLE PRECISION NOT NULL,
      geom GEOMETRY(Point, 4326) NOT NULL,
      accuracy DOUBLE PRECISION DEFAULT 10,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      customer_name TEXT NOT NULL,
      pickup_lat DOUBLE PRECISION NOT NULL,
      pickup_lng DOUBLE PRECISION NOT NULL,
      dropoff_lat DOUBLE PRECISION NOT NULL,
      dropoff_lng DOUBLE PRECISION NOT NULL,
      pickup_geom GEOMETRY(Point, 4326) NOT NULL,
      dropoff_geom GEOMETRY(Point, 4326) NOT NULL,
      zone_id TEXT REFERENCES zones(id),
      status TEXT NOT NULL DEFAULT 'created',
      driver_id TEXT REFERENCES drivers(id),
      deadline TIMESTAMPTZ NOT NULL,
      eta_minutes INTEGER,
      assigned_at TIMESTAMPTZ,
      accepted_at TIMESTAMPTZ,
      picked_up_at TIMESTAMPTZ,
      delivered_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS incidents (
      id TEXT PRIMARY KEY,
      driver_id TEXT REFERENCES drivers(id),
      order_id TEXT REFERENCES orders(id),
      type TEXT NOT NULL,
      location_text TEXT NOT NULL,
      lat DOUBLE PRECISION,
      lng DOUBLE PRECISION,
      expected_delay_min INTEGER NOT NULL DEFAULT 0,
      raw_text TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS events (
      seq BIGSERIAL PRIMARY KEY,
      type TEXT NOT NULL,
      payload JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_zones_geom ON zones USING GIST (geom);
    CREATE INDEX IF NOT EXISTS idx_drivers_geom ON drivers USING GIST (geom);
    CREATE INDEX IF NOT EXISTS idx_driver_locations_driver_time ON driver_locations (driver_id, recorded_at DESC);
    CREATE INDEX IF NOT EXISTS idx_driver_locations_geom ON driver_locations USING GIST (geom);
    CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
    CREATE INDEX IF NOT EXISTS idx_orders_driver ON orders (driver_id);
  `)
}

export async function logEvent(type: string, payload: Record<string, unknown>) {
  const res = await pool.query(
    `INSERT INTO events (type, payload) VALUES ($1, $2) RETURNING seq, type, payload, created_at`,
    [type, JSON.stringify(payload)]
  )
  return res.rows[0]
}
