import { io } from 'socket.io-client'
import { getWaypoints, loadScenario, mulberry32 } from './scenarios.js'

const API_URL = process.env.API_URL || 'http://localhost:4000'
const OSRM_URL = process.env.OSRM_URL || 'http://localhost:5000'

function parseArg(name: string, fallback: string) {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1]
  return fallback
}

const driverCount = Number(parseArg('drivers', '50'))
const speed = Number(parseArg('speed', '1'))
const scenarioName = parseArg('scenario', 'normal')

const scenario = loadScenario(scenarioName)
const rand = mulberry32(scenario.seed)
const waypoints = getWaypoints()

interface SimDriver {
  id: string
  path: [number, number][]
  idx: number
  lat: number
  lng: number
  heading: number
}

const takenOver = new Set<string>()

async function fetchRoadPath(from: [number, number], to: [number, number]): Promise<[number, number][]> {
  try {
    const url = `${OSRM_URL}/route/v1/driving/${from[1]},${from[0]};${to[1]},${to[0]}?overview=full&geometries=geojson`
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) })
    if (res.ok) {
      const data = (await res.json()) as any
      const coords: [number, number][] = data.routes?.[0]?.geometry?.coordinates || []
      if (coords.length >= 2) {
        return coords.map(([lng, lat]) => [lat, lng])
      }
    }
  } catch {
    // fallback if OSRM is not up yet
  }

  const pts: [number, number][] = []
  const steps = 40
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    pts.push([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t])
  }
  return pts
}

function bearing(a: [number, number], b: [number, number]) {
  const dy = b[0] - a[0]
  const dx = b[1] - a[1]
  return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360
}

async function main() {
  console.log(`Starting simulator: ${driverCount} drivers, ${speed}x speed, scenario=${scenarioName}`)
  const socket = io(API_URL, { transports: ['websocket'] })

  socket.on('connect', () => {
    console.log(`Connected to backend ${API_URL}`)
  })

  socket.on('driver:takeover', ({ driverId, controlledBy }: { driverId: string; controlledBy: string }) => {
    if (controlledBy === 'browser') takenOver.add(driverId)
    else takenOver.delete(driverId)
  })

  const drivers: SimDriver[] = []
  for (let i = 1; i <= driverCount; i++) {
    const id = `DRV-${String(i).padStart(2, '0')}`
    const a = waypoints[Math.floor(rand() * waypoints.length)]
    const b = waypoints[Math.floor(rand() * waypoints.length)]
    const path = await fetchRoadPath(a, b)
    drivers.push({
      id,
      path,
      idx: Math.floor(rand() * Math.max(1, path.length - 1)),
      lat: path[0][0],
      lng: path[0][1],
      heading: 0
    })
  }

  let tick = 0
  setInterval(async () => {
    tick++
    const stepSize = Math.max(1, Math.round(speed))

    for (const d of drivers) {
      if (takenOver.has(d.id)) continue

      const prev = d.path[d.idx]
      d.idx += stepSize
      if (d.idx >= d.path.length) {
        d.path.reverse()
        d.idx = 0
      }
      const next = d.path[d.idx]
      d.heading = bearing(prev, next)
      d.lat = next[0]
      d.lng = next[1]

      // occasional signal drop
      if (rand() < scenario.dropRate) continue

      let sendLat = d.lat
      let sendLng = d.lng
      let accuracy = 8
      // occasional noisy GPS spike
      if (rand() < scenario.noiseRate) {
        sendLat += (rand() - 0.5) * 0.004
        sendLng += (rand() - 0.5) * 0.004
        accuracy = 85
      }

      socket.emit('driver:gps', {
        driverId: d.id,
        lat: sendLat,
        lng: sendLng,
        heading: d.heading,
        speed: 30 * speed,
        accuracy,
        source: 'sim',
        ts: new Date().toISOString()
      })
    }

    if (tick % 10 === 0) {
      console.log(`tick=${tick} active=${drivers.length - takenOver.size} takenOver=${takenOver.size}`)
    }
  }, 1000)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
