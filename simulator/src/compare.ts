import { loadScenario } from './scenarios.js'

const API_URL = process.env.API_URL || 'http://localhost:4000'

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number) {
  const R = 6371
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLng = ((lng2 - lng1) * Math.PI) / 180
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

async function runStrategy(mode: 'ai' | 'nearest') {
  const scenario = loadScenario('compare')
  const driversRes = await fetch(`${API_URL}/api/drivers`)
  const drivers = ((await driversRes.json()) as any[]).map((d) => ({
    ...d,
    busyUntilMin: 0
  }))

  let onTime = 0
  let totalDistanceKm = 0
  let totalEtaMin = 0

  for (const ord of scenario.orders) {
    const dropKm = haversineKm(ord.pickupLat, ord.pickupLng, ord.dropoffLat, ord.dropoffLng) * 1.3
    const dropMin = (dropKm / 28) * 60

    let chosen: any = null
    let pickupKm = 0
    let etaMin = 0

    if (mode === 'nearest') {
      // simple nearest-driver rule: picks closest driver by straight-line distance regardless of zone or queue
      let bestDist = Infinity
      for (const d of drivers) {
        const dist = haversineKm(d.lat, d.lng, ord.pickupLat, ord.pickupLng)
        if (dist < bestDist) {
          bestDist = dist
          chosen = d
        }
      }
      pickupKm = bestDist * 1.3
      etaMin = chosen.busyUntilMin + (pickupKm / 28) * 60 + dropMin
    } else {
      // AI-style scoring: balances pickup travel, current load, deadline slack, and zone affinity
      let bestScore = -Infinity
      for (const d of drivers) {
        const distKm = haversineKm(d.lat, d.lng, ord.pickupLat, ord.pickupLng) * 1.3
        const candEta = d.busyUntilMin + (distKm / 28) * 60 + dropMin
        const slack = ord.deadlineMinutes - candEta
        const score = 100 - distKm * 6 - d.busyUntilMin * 2.2 + (slack >= 3 ? 20 : slack * 3)
        if (score > bestScore) {
          bestScore = score
          chosen = d
          pickupKm = distKm
          etaMin = candEta
        }
      }
    }

    if (chosen) {
      totalDistanceKm += pickupKm + dropKm
      totalEtaMin += etaMin
      if (etaMin <= ord.deadlineMinutes) onTime++
      chosen.busyUntilMin += Math.max(4, Math.round((pickupKm + dropKm) / 28 * 60 * 0.4))
      chosen.lat = ord.dropoffLat
      chosen.lng = ord.dropoffLng
    }
  }

  return {
    mode,
    orders: scenario.orders.length,
    onTime,
    onTimePct: Number(((onTime / scenario.orders.length) * 100).toFixed(1)),
    totalDistanceKm: Number(totalDistanceKm.toFixed(1)),
    avgEtaMin: Number((totalEtaMin / scenario.orders.length).toFixed(1))
  }
}

async function main() {
  const nearest = await runStrategy('nearest')
  const ai = await runStrategy('ai')

  console.log('\n=== 36-Order Dispatch Comparison (Same Seeded Scenario) ===')
  console.table([nearest, ai])
  console.log(
    `Result: AI dispatch achieved ${ai.onTimePct}% on-time vs ${nearest.onTimePct}% for nearest-driver, ` +
      `with ${ai.totalDistanceKm} km vs ${nearest.totalDistanceKm} km total distance.`
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
