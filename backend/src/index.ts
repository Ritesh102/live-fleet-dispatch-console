import 'dotenv/config'
import Fastify from 'fastify'
import cors from '@fastify/cors'
import { Server } from 'socket.io'
import { pool } from './db.js'
import { seedData } from './seed.js'
import { getRoute } from './osrm.js'
import { assignOrder, createOrder, respondToOffer, updateOrderStatus } from './orders.js'
import { askCopilot, getDispatchSuggestions, parseVoiceIncident } from './ai.js'

const PORT = Number(process.env.PORT || 4000)

const app = Fastify({ logger: false })
await app.register(cors, { origin: true })

const io = new Server(app.server, {
  cors: { origin: true }
})

const takenOverDrivers = new Set<string>()

function broadcast(event: string, data: unknown) {
  io.emit(event, data)
}

async function handleGpsUpdate(msg: {
  driverId: string
  lat: number
  lng: number
  heading?: number
  speed?: number
  accuracy?: number
  ts?: string
  source?: 'sim' | 'browser'
}) {
  if (msg.source === 'sim' && takenOverDrivers.has(msg.driverId)) {
    return
  }

  const ts = msg.ts || new Date().toISOString()

  const { rows } = await pool.query(
    `INSERT INTO drivers (id, name, status, lat, lng, heading, speed, geom, zone_id, controlled_by, last_seen, updated_at)
     VALUES (
       $1, $1, 'idle', $2, $3, $4, $5,
       ST_SetSRID(ST_MakePoint($3, $2), 4326),
       (SELECT id FROM zones WHERE ST_Contains(geom, ST_SetSRID(ST_MakePoint($3, $2), 4326)) LIMIT 1),
       $6, $7, NOW()
     )
     ON CONFLICT (id) DO UPDATE SET
       lat = EXCLUDED.lat,
       lng = EXCLUDED.lng,
       heading = EXCLUDED.heading,
       speed = EXCLUDED.speed,
       geom = EXCLUDED.geom,
       zone_id = EXCLUDED.zone_id,
       controlled_by = EXCLUDED.controlled_by,
       last_seen = EXCLUDED.last_seen,
       updated_at = NOW()
     RETURNING id, name, status, lat, lng, heading, speed, zone_id, controlled_by, last_seen`,
    [
      msg.driverId,
      msg.lat,
      msg.lng,
      msg.heading || 0,
      msg.speed || 0,
      msg.source || 'sim',
      ts
    ]
  )

  await pool.query(
    `INSERT INTO driver_locations (driver_id, lat, lng, geom, accuracy, recorded_at)
     VALUES ($1, $2, $3, ST_SetSRID(ST_MakePoint($3, $2), 4326), $4, $5)`,
    [msg.driverId, msg.lat, msg.lng, msg.accuracy || 10, ts]
  )

  io.emit('driver:pos', {
    ...rows[0],
    sentAt: Date.now()
  })
}

io.on('connection', (socket) => {
  socket.on('driver:gps', async (msg) => {
    try {
      await handleGpsUpdate(msg)
    } catch (err) {
      console.error('gps error', err)
    }
  })

  socket.on('driver:gps_batch', async (items: any[]) => {
    if (!Array.isArray(items)) return
    const sorted = [...items].sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime())
    for (const item of sorted) {
      try {
        await handleGpsUpdate(item)
      } catch (err) {
        console.error('batch gps error', err)
      }
    }
  })

  socket.on('driver:takeover', async ({ driverId }: { driverId: string }) => {
    takenOverDrivers.add(driverId)
    await pool.query(`UPDATE drivers SET controlled_by = 'browser' WHERE id = $1`, [driverId])
    io.emit('driver:takeover', { driverId, controlledBy: 'browser' })
  })

  socket.on('driver:release', async ({ driverId }: { driverId: string }) => {
    takenOverDrivers.delete(driverId)
    await pool.query(`UPDATE drivers SET controlled_by = 'sim' WHERE id = $1`, [driverId])
    io.emit('driver:takeover', { driverId, controlledBy: 'sim' })
  })

  socket.on('dispatcher:sync', async ({ afterSeq }: { afterSeq: number }) => {
    const { rows } = await pool.query(
      `SELECT seq, type, payload, created_at FROM events WHERE seq > $1 ORDER BY seq ASC LIMIT 500`,
      [afterSeq || 0]
    )
    socket.emit('dispatcher:replay', rows)
  })
})

app.get('/api/health', async () => ({ ok: true, time: new Date().toISOString() }))

app.get('/api/zones', async () => {
  const { rows } = await pool.query(`
    SELECT z.id, z.name, z.color, ST_AsGeoJSON(z.geom)::json AS geojson,
      (SELECT COUNT(*)::int FROM drivers d WHERE d.zone_id = z.id) AS driver_count,
      (SELECT COUNT(*)::int FROM drivers d WHERE d.zone_id = z.id AND d.status = 'idle') AS idle_count,
      (SELECT COUNT(*)::int FROM orders o WHERE o.zone_id = z.id AND o.status != 'delivered') AS order_count
    FROM zones z
    ORDER BY z.name
  `)
  return rows
})

app.get('/api/drivers', async () => {
  const { rows } = await pool.query(
    `SELECT id, name, status, lat, lng, heading, speed, zone_id, controlled_by, last_seen
     FROM drivers
     ORDER BY id`
  )
  return rows
})

app.get('/api/drivers/:id/history', async (req) => {
  const { id } = req.params as { id: string }
  const { rows } = await pool.query(
    `SELECT lat, lng, accuracy, recorded_at
     FROM driver_locations
     WHERE driver_id = $1 AND recorded_at >= NOW() - INTERVAL '30 minutes'
     ORDER BY recorded_at ASC`,
    [id]
  )
  return rows
})

app.get('/api/drivers/:id/route', async (req) => {
  const { id } = req.params as { id: string }
  const dRes = await pool.query(`SELECT lat, lng FROM drivers WHERE id = $1`, [id])
  if (dRes.rowCount === 0) return { coordinates: [] }
  const drv = dRes.rows[0]

  const oRes = await pool.query(
    `SELECT * FROM orders WHERE driver_id = $1 AND status IN ('assigned', 'picked_up') LIMIT 1`,
    [id]
  )
  if (oRes.rowCount === 0) return { coordinates: [] }
  const ord = oRes.rows[0]

  const targetLat = ord.status === 'assigned' ? ord.pickup_lat : ord.dropoff_lat
  const targetLng = ord.status === 'assigned' ? ord.pickup_lng : ord.dropoff_lng
  const route = await getRoute(drv.lat, drv.lng, targetLat, targetLng)
  return { orderId: ord.id, status: ord.status, ...route }
})

app.post('/api/gps', async (req) => {
  const body = req.body as any
  await handleGpsUpdate(body)
  return { ok: true }
})

app.get('/api/orders', async () => {
  const { rows } = await pool.query(`SELECT * FROM orders ORDER BY created_at DESC LIMIT 200`)
  return rows
})

app.post('/api/orders', async (req, reply) => {
  const body = req.body as any
  const order = await createOrder(body, broadcast)
  reply.code(201).send(order)
})

app.post('/api/orders/:id/assign', async (req, reply) => {
  const { id } = req.params as { id: string }
  const { driverId, skipTimeout } = req.body as { driverId: string; skipTimeout?: boolean }
  const result = await assignOrder(id, driverId, broadcast, Boolean(skipTimeout))
  if (!result.ok) {
    reply.code(result.status).send({ error: result.error })
    return
  }
  reply.send(result.order)
})

app.post('/api/orders/:id/respond', async (req, reply) => {
  const { id } = req.params as { id: string }
  const { driverId, accept } = req.body as { driverId: string; accept: boolean }
  const result = await respondToOffer(id, driverId, Boolean(accept), broadcast)
  if (!result.ok) {
    reply.code(result.status).send({ error: result.error })
    return
  }
  reply.send(result.order)
})

app.post('/api/orders/:id/status', async (req, reply) => {
  const { id } = req.params as { id: string }
  const { status } = req.body as { status: 'picked_up' | 'delivered' }
  const result = await updateOrderStatus(id, status, broadcast)
  if (!result.ok) {
    reply.code(result.status).send({ error: result.error })
    return
  }
  reply.send(result.order)
})

app.get('/api/orders/:id/suggestions', async (req, reply) => {
  const { id } = req.params as { id: string }
  const q = req.query as { llm?: string }
  const res = await getDispatchSuggestions(id, q.llm !== 'false')
  if (!res) {
    reply.code(404).send({ error: 'Order not found' })
    return
  }
  return res
})

app.post('/api/ai/copilot', async (req) => {
  const { question } = req.body as { question: string }
  return askCopilot(question)
})

app.get('/api/incidents', async () => {
  const { rows } = await pool.query(`SELECT * FROM incidents ORDER BY created_at DESC LIMIT 50`)
  return rows
})

app.post('/api/incidents', async (req, reply) => {
  const body = req.body as { driverId?: string; orderId?: string; text: string }
  const res = await parseVoiceIncident(body, broadcast)
  reply.code(201).send(res)
})

app.get('/api/events', async (req) => {
  const q = req.query as { afterSeq?: string }
  const afterSeq = Number(q.afterSeq || 0)
  const { rows } = await pool.query(
    `SELECT seq, type, payload, created_at FROM events WHERE seq > $1 ORDER BY seq ASC LIMIT 500`,
    [afterSeq]
  )
  return rows
})

async function start() {
  await seedData()
  await app.listen({ port: PORT, host: '0.0.0.0' })
  console.log(`Backend listening on :${PORT}`)
}

start().catch((err) => {
  console.error(err)
  process.exit(1)
})
