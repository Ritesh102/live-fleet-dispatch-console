export function mulberry32(seed: number) {
  let a = seed >>> 0
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface ScenarioOrder {
  id: string
  customerName: string
  pickupLat: number
  pickupLng: number
  dropoffLat: number
  dropoffLng: number
  deadlineMinutes: number
  spawnAtSec: number
}

export interface Scenario {
  name: string
  seed: number
  dropRate: number
  noiseRate: number
  orders: ScenarioOrder[]
}

const WAYPOINTS: [number, number][] = [
  [28.6328, 77.2197], // Connaught Place
  [28.6519, 77.1909], // Karol Bagh
  [28.6862, 77.2217], // Civil Lines
  [28.5672, 77.2100], // AIIMS
  [28.5494, 77.2001], // Hauz Khas
  [28.5355, 77.2513], // Kalkaji
  [28.6289, 77.2789], // Laxmi Nagar
  [28.6468, 77.2955], // Preet Vihar
  [28.6304, 77.0996], // Janakpuri
  [28.6505, 77.1220], // Rajouri Garden
  [28.6139, 77.2090], // India Gate
  [28.5921, 77.2290], // Lodhi Colony
  [28.6692, 77.1520], // Punjabi Bagh
  [28.5800, 77.1750], // Chanakyapuri
  [28.6050, 77.2850], // Mayur Vihar
  [28.5245, 77.1855]  // Saket
]

export function getWaypoints() {
  return WAYPOINTS
}

export function loadScenario(name: string): Scenario {
  const seed = name === 'compare' ? 202602 : name === 'rush' ? 202603 : 202601
  const rand = mulberry32(seed)
  const orderCount = name === 'compare' ? 36 : name === 'rush' ? 24 : 12
  const orders: ScenarioOrder[] = []

  for (let i = 0; i < orderCount; i++) {
    const p = WAYPOINTS[Math.floor(rand() * WAYPOINTS.length)]
    let d = WAYPOINTS[Math.floor(rand() * WAYPOINTS.length)]
    if (d[0] === p[0] && d[1] === p[1]) {
      d = WAYPOINTS[(i + 3) % WAYPOINTS.length]
    }
    orders.push({
      id: `SCN-${name.toUpperCase()}-${String(i + 1).padStart(2, '0')}`,
      customerName: `Customer ${i + 1}`,
      pickupLat: Number((p[0] + (rand() - 0.5) * 0.01).toFixed(5)),
      pickupLng: Number((p[1] + (rand() - 0.5) * 0.01).toFixed(5)),
      dropoffLat: Number((d[0] + (rand() - 0.5) * 0.01).toFixed(5)),
      dropoffLng: Number((d[1] + (rand() - 0.5) * 0.01).toFixed(5)),
      deadlineMinutes: Math.round(18 + rand() * 25),
      spawnAtSec: i * 4
    })
  }

  return {
    name,
    seed,
    dropRate: 0.03,
    noiseRate: 0.04,
    orders
  }
}
