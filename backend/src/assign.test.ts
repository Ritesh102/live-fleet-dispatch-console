import { describe, it, expect, beforeAll } from 'vitest'

const API = process.env.API_URL || 'http://localhost:4000'

describe('concurrent order assignment', () => {
  const driverId = 'DRV-01'
  const orderIds: string[] = []

  beforeAll(async () => {
    const health = await fetch(`${API}/api/health`)
    expect(health.ok).toBe(true)

    for (let i = 0; i < 20; i++) {
      const res = await fetch(`${API}/api/orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: `TEST-CONC-${Date.now()}-${i}`,
          customerName: `Race Test ${i}`,
          pickupLat: 28.64,
          pickupLng: 77.21,
          dropoffLat: 28.66,
          dropoffLng: 77.23,
          deadlineMinutes: 30
        })
      })
      const ord = (await res.json()) as any
      orderIds.push(ord.id)
    }
  })

  it('allows exactly 1 of 20 simultaneous assignment requests for the same driver', async () => {
    const results = await Promise.all(
      orderIds.map((orderId) =>
        fetch(`${API}/api/orders/${orderId}/assign`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ driverId, skipTimeout: true })
        })
      )
    )

    const ok = results.filter((r) => r.status === 200)
    const conflicts = results.filter((r) => r.status === 409)

    expect(ok.length).toBe(1)
    expect(conflicts.length).toBe(19)
  })
})
