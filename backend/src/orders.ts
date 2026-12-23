import { pool, logEvent } from './db.js'
import { getRoute } from './osrm.js'

const pendingTimers = new Map<string, NodeJS.Timeout>()

export type BroadcastFn = (event: string, data: unknown) => void

export async function createOrder(
  input: {
    id?: string
    customerName: string
    pickupLat: number
    pickupLng: number
    dropoffLat: number
    dropoffLng: number
    deadlineMinutes?: number
    deadline?: string
  },
  broadcast: BroadcastFn
) {
  const id = input.id || `ORD-${Math.floor(1000 + Math.random() * 9000)}`
  const deadline =
    input.deadline || new Date(Date.now() + (input.deadlineMinutes || 35) * 60_000).toISOString()

  const { rows } = await pool.query(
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
       $7
     )
     RETURNING *`,
    [
      id,
      input.customerName,
      input.pickupLat,
      input.pickupLng,
      input.dropoffLat,
      input.dropoffLng,
      deadline
    ]
  )

  const order = rows[0]
  const ev = await logEvent('order:created', { order })
  broadcast('order:event', ev)
  return order
}

export async function assignOrder(
  orderId: string,
  driverId: string,
  broadcast: BroadcastFn,
  skipTimeout = false
) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')

    // lock the driver row so two assigns can't both win
    const drvRes = await client.query(
      `SELECT id, status, lat, lng FROM drivers WHERE id = $1 FOR UPDATE`,
      [driverId]
    )
    if (drvRes.rowCount === 0) {
      await client.query('ROLLBACK')
      return { ok: false, status: 404, error: 'Driver not found' }
    }
    const drv = drvRes.rows[0]
    if (drv.status !== 'idle') {
      await client.query('ROLLBACK')
      return { ok: false, status: 409, error: `Driver ${driverId} is already ${drv.status}` }
    }

    const ordRes = await client.query(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    )
    if (ordRes.rowCount === 0) {
      await client.query('ROLLBACK')
      return { ok: false, status: 404, error: 'Order not found' }
    }
    const ord = ordRes.rows[0]
    if (ord.status !== 'created') {
      await client.query('ROLLBACK')
      return { ok: false, status: 409, error: `Order ${orderId} is already ${ord.status}` }
    }

    const toPickup = await getRoute(drv.lat, drv.lng, ord.pickup_lat, ord.pickup_lng)
    const toDrop = await getRoute(ord.pickup_lat, ord.pickup_lng, ord.dropoff_lat, ord.dropoff_lng)
    const etaMinutes = Math.max(1, Math.round((toPickup.durationSeconds + toDrop.durationSeconds) / 60))

    await client.query(
      `UPDATE drivers SET status = 'assigned', updated_at = NOW() WHERE id = $1`,
      [driverId]
    )
    const updated = await client.query(
      `UPDATE orders
       SET status = 'assigned', driver_id = $1, eta_minutes = $2, assigned_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [driverId, etaMinutes, orderId]
    )

    await client.query('COMMIT')

    const order = updated.rows[0]
    const ev = await logEvent('order:assigned', { order, driverId })
    broadcast('order:event', ev)
    broadcast(`driver:${driverId}:offer`, { order, expiresInSec: 30 })

    if (!skipTimeout) {
      scheduleOfferTimeout(orderId, driverId, broadcast)
    }

    return { ok: true, status: 200, order }
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

function scheduleOfferTimeout(orderId: string, driverId: string, broadcast: BroadcastFn) {
  const prev = pendingTimers.get(orderId)
  if (prev) clearTimeout(prev)

  const timer = setTimeout(async () => {
    pendingTimers.delete(orderId)
    const { rows } = await pool.query(
      `SELECT status, accepted_at, driver_id FROM orders WHERE id = $1`,
      [orderId]
    )
    const ord = rows[0]
    if (!ord || ord.status !== 'assigned' || ord.accepted_at || ord.driver_id !== driverId) return

    await respondToOffer(orderId, driverId, false, broadcast, 'timeout')
  }, 30_000)

  pendingTimers.set(orderId, timer)
}

export async function respondToOffer(
  orderId: string,
  driverId: string,
  accept: boolean,
  broadcast: BroadcastFn,
  reason?: string
) {
  const timer = pendingTimers.get(orderId)
  if (timer) {
    clearTimeout(timer)
    pendingTimers.delete(orderId)
  }

  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const ordRes = await client.query(
      `SELECT * FROM orders WHERE id = $1 AND driver_id = $2 FOR UPDATE`,
      [orderId, driverId]
    )
    if (ordRes.rowCount === 0) {
      await client.query('ROLLBACK')
      return { ok: false, status: 404, error: 'Offer not found' }
    }

    if (accept) {
      await client.query(`UPDATE drivers SET status = 'busy', updated_at = NOW() WHERE id = $1`, [driverId])
      const res = await client.query(
        `UPDATE orders SET accepted_at = NOW() WHERE id = $1 RETURNING *`,
        [orderId]
      )
      await client.query('COMMIT')
      const ev = await logEvent('order:accepted', { order: res.rows[0], driverId })
      broadcast('order:event', ev)
      return { ok: true, status: 200, order: res.rows[0] }
    } else {
      await client.query(`UPDATE drivers SET status = 'idle', updated_at = NOW() WHERE id = $1`, [driverId])
      const res = await client.query(
        `UPDATE orders
         SET status = 'created', driver_id = NULL, assigned_at = NULL, eta_minutes = NULL
         WHERE id = $1
         RETURNING *`,
        [orderId]
      )
      await client.query('COMMIT')
      const ev = await logEvent('order:rejected', {
        order: res.rows[0],
        driverId,
        reason: reason || 'rejected'
      })
      broadcast('order:event', ev)
      return { ok: true, status: 200, order: res.rows[0] }
    }
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

export async function updateOrderStatus(
  orderId: string,
  status: 'picked_up' | 'delivered',
  broadcast: BroadcastFn
) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const ordRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [orderId])
    if (ordRes.rowCount === 0) {
      await client.query('ROLLBACK')
      return { ok: false, status: 404, error: 'Order not found' }
    }
    const ord = ordRes.rows[0]

    const col = status === 'picked_up' ? 'picked_up_at' : 'delivered_at'
    const res = await client.query(
      `UPDATE orders SET status = $1, ${col} = NOW() WHERE id = $2 RETURNING *`,
      [status, orderId]
    )

    if (status === 'delivered' && ord.driver_id) {
      await client.query(`UPDATE drivers SET status = 'idle', updated_at = NOW() WHERE id = $1`, [
        ord.driver_id
      ])
    }

    await client.query('COMMIT')
    const ev = await logEvent(`order:${status}`, { order: res.rows[0] })
    broadcast('order:event', ev)
    return { ok: true, status: 200, order: res.rows[0] }
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}
