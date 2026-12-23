import { initDb, pool } from './db.js'

const ZONES = [
  {
    id: 'north',
    name: 'North Zone',
    color: '#3b82f6',
    wkt: 'POLYGON((77.12 28.63, 77.26 28.63, 77.26 28.72, 77.12 28.72, 77.12 28.63))'
  },
  {
    id: 'south',
    name: 'South Zone',
    color: '#10b981',
    wkt: 'POLYGON((77.14 28.50, 77.28 28.50, 77.28 28.60, 77.14 28.60, 77.14 28.50))'
  },
  {
    id: 'east',
    name: 'East Zone',
    color: '#f59e0b',
    wkt: 'POLYGON((77.24 28.58, 77.33 28.58, 77.33 28.68, 77.24 28.68, 77.24 28.58))'
  },
  {
    id: 'west',
    name: 'West Zone',
    color: '#8b5cf6',
    wkt: 'POLYGON((77.06 28.58, 77.16 28.58, 77.16 28.67, 77.06 28.67, 77.06 28.58))'
  }
]

const SEED_ORDERS = [
  { id: 'ORD-101', customer: 'Aarav Sharma', pLat: 28.651, pLng: 77.190, dLat: 28.685, dLng: 77.215, mins: 35 },
  { id: 'ORD-102', customer: 'Priya Nair', pLat: 28.545, pLng: 77.192, dLat: 28.568, dLng: 77.243, mins: 40 },
  { id: 'ORD-103', customer: 'Rohan Verma', pLat: 28.628, pLng: 77.278, dLat: 28.646, dLng: 77.295, mins: 30 },
  { id: 'ORD-104', customer: 'Sneha Gupta', pLat: 28.630, pLng: 77.110, dLat: 28.612, dLng: 77.095, mins: 45 },
  { id: 'ORD-105', customer: 'Kabir Mehta', pLat: 28.668, pLng: 77.225, dLat: 28.640, dLng: 77.210, mins: 25 },
  { id: 'ORD-106', customer: 'Ananya Roy', pLat: 28.532, pLng: 77.220, dLat: 28.580, dLng: 77.210, mins: 50 }
]

export async function seedData() {
  await initDb()

  for (const z of ZONES) {
    await pool.query(
      `INSERT INTO zones (id, name, color, geom)
       VALUES ($1, $2, $3, ST_GeomFromText($4, 4326))
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, color = EXCLUDED.color, geom = EXCLUDED.geom`,
      [z.id, z.name, z.color, z.wkt]
    )
  }

  const { rows: existingDrivers } = await pool.query(`SELECT COUNT(*)::int AS c FROM drivers`)
  if (existingDrivers[0].c === 0) {
    for (let i = 1; i <= 50; i++) {
      const id = `DRV-${String(i).padStart(2, '0')}`
      const lat = 28.52 + ((i * 37) % 180) / 1000
      const lng = 77.08 + ((i * 53) % 230) / 1000
      await pool.query(
        `INSERT INTO drivers (id, name, status, lat, lng, geom, zone_id)
         VALUES (
           $1, $2, 'idle', $3, $4,
           ST_SetSRID(ST_MakePoint($4, $3), 4326),
           (SELECT id FROM zones WHERE ST_Contains(geom, ST_SetSRID(ST_MakePoint($4, $3), 4326)) LIMIT 1)
         )
         ON CONFLICT (id) DO NOTHING`,
        [id, `Driver ${i}`, lat, lng]
      )
    }
  }

  const { rows: existingOrders } = await pool.query(`SELECT COUNT(*)::int AS c FROM orders`)
  if (existingOrders[0].c === 0) {
    for (const o of SEED_ORDERS) {
      await pool.query(
        `INSERT INTO orders (
           id, customer_name, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
           pickup_geom, dropoff_geom, zone_id, status, deadline
         )
         VALUES (
           $1, $2, $3, $4, $5, $6,
           ST_SetSRID(ST_MakePoint($4, $3), 4326),
           ST_SetSRID(ST_MakePoint($6, $5), 4326),
           (SELECT id FROM zones WHERE ST_Contains(geom, ST_SetSRID(ST_MakePoint($4, $3), 4326)) LIMIT 1),
           'created',
           NOW() + ($7 || ' minutes')::interval
         )
         ON CONFLICT (id) DO NOTHING`,
        [o.id, o.customer, o.pLat, o.pLng, o.dLat, o.dLng, o.mins]
      )
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  seedData()
    .then(() => {
      console.log('Seed complete')
      process.exit(0)
    })
    .catch((err) => {
      console.error(err)
      process.exit(1)
    })
}
