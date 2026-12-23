const OSRM_URL = process.env.OSRM_URL || 'http://localhost:5000'

export interface RouteResult {
  distanceMeters: number
  durationSeconds: number
  coordinates: [number, number][]
}

export function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number) {
  const R = 6371000
  const dLat = ((lat2 - lat1) * Math.PI) / 180
  const dLng = ((lng2 - lng1) * Math.PI) / 180
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

export async function getRoute(
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number
): Promise<RouteResult> {
  try {
    const url = `${OSRM_URL}/route/v1/driving/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson`
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) })
    if (res.ok) {
      const data = (await res.json()) as any
      const r = data.routes?.[0]
      if (r) {
        return {
          distanceMeters: r.distance,
          durationSeconds: r.duration,
          coordinates: r.geometry.coordinates
        }
      }
    }
  } catch {
    // fall back to straight-line estimate if OSRM is still building or offline
  }

  const straight = haversineMeters(fromLat, fromLng, toLat, toLng)
  const distanceMeters = straight * 1.3
  const durationSeconds = distanceMeters / 8.33
  return {
    distanceMeters,
    durationSeconds,
    coordinates: [
      [fromLng, fromLat],
      [toLng, toLat]
    ]
  }
}
