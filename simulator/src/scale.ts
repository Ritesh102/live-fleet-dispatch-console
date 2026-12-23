import { io } from 'socket.io-client'

const API_URL = process.env.API_URL || 'http://localhost:4000'

function percentile(arr: number[], p: number) {
  if (arr.length === 0) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]
}

async function runStep(driverCount: number, durationSec = 5) {
  const socket = io(API_URL, { transports: ['websocket'] })
  await new Promise<void>((resolve) => socket.on('connect', () => resolve()))

  const latencies: number[] = []
  const sentAtMap = new Map<string, number>()

  socket.on('driver:pos', (msg: any) => {
    const start = sentAtMap.get(msg.id)
    if (start) {
      latencies.push(Date.now() - start)
      sentAtMap.delete(msg.id)
    }
  })

  for (let s = 0; s < durationSec; s++) {
    const t0 = Date.now()
    for (let i = 1; i <= driverCount; i++) {
      const id = `DRV-${String(i).padStart(2, '0')}`
      sentAtMap.set(id, Date.now())
      socket.emit('driver:gps', {
        driverId: id,
        lat: 28.55 + (i % 100) * 0.001,
        lng: 77.15 + (i % 100) * 0.001,
        heading: 90,
        speed: 35,
        source: 'sim',
        ts: new Date().toISOString()
      })
    }
    const elapsed = Date.now() - t0
    if (elapsed < 1000) {
      await new Promise((r) => setTimeout(r, 1000 - elapsed))
    }
  }

  await new Promise((r) => setTimeout(r, 1000))
  socket.disconnect()

  return {
    drivers: driverCount,
    samples: latencies.length,
    p50ms: percentile(latencies, 50),
    p95ms: percentile(latencies, 95),
    p99ms: percentile(latencies, 99)
  }
}

async function main() {
  const steps = [50, 100, 200, 400, 800]
  const results = []

  for (const count of steps) {
    const r = await runStep(count, 4)
    results.push(r)
    console.log(
      `drivers=${r.drivers} samples=${r.samples} p50=${r.p50ms}ms p95=${r.p95ms}ms p99=${r.p99ms}ms`
    )
    if (r.p95ms > 2000) {
      console.log(`Threshold exceeded (>2000ms p95) at ${count} drivers.`)
      break
    }
  }

  console.table(results)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
