import { useEffect, useRef, useState } from 'react'
import maplibregl from 'maplibre-gl'
import { io, Socket } from 'socket.io-client'

const API = import.meta.env.VITE_API_URL || 'http://localhost:4000'

interface Driver {
  id: string
  name: string
  status: string
  lat: number
  lng: number
  heading: number
  zone_id: string | null
  controlled_by?: string
}

interface Zone {
  id: string
  name: string
  color: string
  geojson: any
  driver_count: number
  idle_count: number
  order_count: number
}

interface Order {
  id: string
  customer_name: string
  pickup_lat: number
  pickup_lng: number
  dropoff_lat: number
  dropoff_lng: number
  zone_id: string | null
  status: string
  driver_id: string | null
  deadline: string
  eta_minutes: number | null
}

interface Incident {
  id: string
  driver_id: string | null
  type: string
  location_text: string
  expected_delay_min: number
  raw_text: string
  created_at: string
}

export default function DispatchApp() {
  const mapRef = useRef<HTMLDivElement | null>(null)
  const mapObj = useRef<maplibregl.Map | null>(null)
  const socketRef = useRef<Socket | null>(null)
  const lastSeqRef = useRef<number>(0)

  // live driver positions for smooth interpolation
  const driversRef = useRef<Map<string, Driver & { prevLat: number; prevLng: number; t0: number }>>(
    new Map()
  )

  const [zones, setZones] = useState<Zone[]>([])
  const [drivers, setDrivers] = useState<Driver[]>([])
  const [orders, setOrders] = useState<Order[]>([])
  const [incidents, setIncidents] = useState<Incident[]>([])
  const [selectedDriver, setSelectedDriver] = useState<string | null>(null)
  const [latencyMs, setLatencyMs] = useState<number>(0)
  const [connected, setConnected] = useState<boolean>(false)

  // create order form
  const [customerName, setCustomerName] = useState('New Customer')
  const [pickupLat, setPickupLat] = useState('28.6328')
  const [pickupLng, setPickupLng] = useState('77.2197')
  const [dropoffLat, setDropoffLat] = useState('28.5672')
  const [dropoffLng, setDropoffLng] = useState('77.2100')
  const [deadlineMins, setDeadlineMins] = useState('35')
  const [assignPick, setAssignPick] = useState<Record<string, string>>({})
  const [suggestions, setSuggestions] = useState<Record<string, any[]>>({})
  const [msg, setMsg] = useState('')

  // copilot
  const [question, setQuestion] = useState('')
  const [copilotAns, setCopilotAns] = useState<string>('')
  const [copilotLoading, setCopilotLoading] = useState(false)

  async function refreshAll() {
    const [zRes, dRes, oRes, iRes] = await Promise.all([
      fetch(`${API}/api/zones`),
      fetch(`${API}/api/drivers`),
      fetch(`${API}/api/orders`),
      fetch(`${API}/api/incidents`)
    ])
    const zData = (await zRes.json()) as Zone[]
    const dData = (await dRes.json()) as Driver[]
    const oData = (await oRes.json()) as Order[]
    const iData = (await iRes.json()) as Incident[]

    setZones(zData)
    setDrivers(dData)
    setOrders(oData)
    setIncidents(iData)

    const now = performance.now()
    for (const d of dData) {
      const existing = driversRef.current.get(d.id)
      driversRef.current.set(d.id, {
        ...d,
        prevLat: existing ? existing.lat : d.lat,
        prevLng: existing ? existing.lng : d.lng,
        t0: now
      })
    }

    const map = mapObj.current
    if (map && map.getSource('zones')) {
      ;(map.getSource('zones') as maplibregl.GeoJSONSource).setData({
        type: 'FeatureCollection',
        features: zData.map((z) => ({
          type: 'Feature',
          properties: { id: z.id, name: z.name, color: z.color },
          geometry: z.geojson
        }))
      })
    }
  }

  useEffect(() => {
    if (!mapRef.current) return
    const map = new maplibregl.Map({
      container: mapRef.current,
      style: 'https://tiles.openfreemap.org/styles/liberty',
      center: [77.21, 28.61],
      zoom: 11.2
    })
    mapObj.current = map

    map.on('load', () => {
      map.addSource('zones', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      })
      map.addLayer({
        id: 'zones-fill',
        type: 'fill',
        source: 'zones',
        paint: { 'fill-color': ['get', 'color'], 'fill-opacity': 0.14 }
      })
      map.addLayer({
        id: 'zones-line',
        type: 'line',
        source: 'zones',
        paint: { 'line-color': ['get', 'color'], 'line-width': 2 }
      })

      map.addSource('history', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      })
      map.addLayer({
        id: 'history-line',
        type: 'line',
        source: 'history',
        paint: { 'line-color': '#94a3b8', 'line-width': 3, 'line-dasharray': [2, 2] }
      })

      map.addSource('route', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      })
      map.addLayer({
        id: 'route-line',
        type: 'line',
        source: 'route',
        paint: { 'line-color': '#38bdf8', 'line-width': 4 }
      })

      map.addSource('drivers', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      })
      map.addLayer({
        id: 'drivers-circle',
        type: 'circle',
        source: 'drivers',
        paint: {
          'circle-radius': 6,
          'circle-stroke-width': 2,
          'circle-stroke-color': '#0f172a',
          'circle-color': [
            'match',
            ['get', 'status'],
            'idle',
            '#22c55e',
            'assigned',
            '#f59e0b',
            'busy',
            '#3b82f6',
            '#94a3b8'
          ]
        }
      })

      map.on('click', 'drivers-circle', (e) => {
        const id = e.features?.[0]?.properties?.id
        if (id) selectDriver(id)
      })

      refreshAll()
    })

    let rafId = 0
    const renderLoop = () => {
      const m = mapObj.current
      if (m && m.getSource('drivers')) {
        const now = performance.now()
        const features: any[] = []
        for (const d of driversRef.current.values()) {
          const frac = Math.min(1, (now - d.t0) / 950)
          const lat = d.prevLat + (d.lat - d.prevLat) * frac
          const lng = d.prevLng + (d.lng - d.prevLng) * frac
          features.push({
            type: 'Feature',
            properties: { id: d.id, status: d.status },
            geometry: { type: 'Point', coordinates: [lng, lat] }
          })
        }
        ;(m.getSource('drivers') as maplibregl.GeoJSONSource).setData({
          type: 'FeatureCollection',
          features
        })
      }
      rafId = requestAnimationFrame(renderLoop)
    }
    rafId = requestAnimationFrame(renderLoop)

    return () => {
      cancelAnimationFrame(rafId)
      map.remove()
    }
  }, [])

  useEffect(() => {
    const socket = io(API, { transports: ['websocket'] })
    socketRef.current = socket

    socket.on('connect', () => {
      setConnected(true)
      if (lastSeqRef.current > 0) {
        socket.emit('dispatcher:sync', { afterSeq: lastSeqRef.current })
      }
    })

    socket.on('disconnect', () => setConnected(false))

    socket.on('driver:pos', (d: Driver & { sentAt?: number }) => {
      if (d.sentAt) {
        setLatencyMs(Math.max(0, Date.now() - d.sentAt))
      }
      const prev = driversRef.current.get(d.id)
      driversRef.current.set(d.id, {
        ...d,
        prevLat: prev ? prev.lat : d.lat,
        prevLng: prev ? prev.lng : d.lng,
        t0: performance.now()
      })
    })

    const applyEvent = (ev: any) => {
      if (ev.seq && Number(ev.seq) > lastSeqRef.current) {
        lastSeqRef.current = Number(ev.seq)
      }
      refreshAll()
    }

    socket.on('order:event', applyEvent)
    socket.on('dispatcher:replay', (events: any[]) => {
      for (const ev of events) {
        if (ev.seq && Number(ev.seq) > lastSeqRef.current) {
          lastSeqRef.current = Number(ev.seq)
        }
      }
      if (events.length > 0) refreshAll()
    })

    const zoneTimer = setInterval(refreshAll, 5000)
    return () => {
      clearInterval(zoneTimer)
      socket.disconnect()
    }
  }, [])

  async function selectDriver(id: string) {
    setSelectedDriver(id)
    const [hRes, rRes] = await Promise.all([
      fetch(`${API}/api/drivers/${id}/history`),
      fetch(`${API}/api/drivers/${id}/route`)
    ])
    const history = (await hRes.json()) as any[]
    const route = (await rRes.json()) as any

    const map = mapObj.current
    if (!map) return

    if (map.getSource('history')) {
      ;(map.getSource('history') as maplibregl.GeoJSONSource).setData({
        type: 'FeatureCollection',
        features:
          history.length > 1
            ? [
                {
                  type: 'Feature',
                  properties: {},
                  geometry: {
                    type: 'LineString',
                    coordinates: history.map((p) => [p.lng, p.lat])
                  }
                }
              ]
            : []
      })
    }

    if (map.getSource('route')) {
      ;(map.getSource('route') as maplibregl.GeoJSONSource).setData({
        type: 'FeatureCollection',
        features:
          route.coordinates?.length > 1
            ? [
                {
                  type: 'Feature',
                  properties: {},
                  geometry: { type: 'LineString', coordinates: route.coordinates }
                }
              ]
            : []
      })
    }
  }

  async function handleCreateOrder(e: React.FormEvent) {
    e.preventDefault()
    setMsg('')
    const res = await fetch(`${API}/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customerName,
        pickupLat: Number(pickupLat),
        pickupLng: Number(pickupLng),
        dropoffLat: Number(dropoffLat),
        dropoffLng: Number(dropoffLng),
        deadlineMinutes: Number(deadlineMins)
      })
    })
    if (res.ok) {
      setMsg('Order created')
      refreshAll()
    }
  }

  async function handleSuggest(orderId: string) {
    const res = await fetch(`${API}/api/orders/${orderId}/suggestions`)
    if (res.ok) {
      const data = await res.json()
      setSuggestions((prev) => ({ ...prev, [orderId]: data.suggestions || [] }))
    }
  }

  async function handleAssign(orderId: string, driverId: string) {
    setMsg('')
    const res = await fetch(`${API}/api/orders/${orderId}/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverId })
    })
    const data = await res.json()
    if (!res.ok) {
      setMsg(`Assign failed: ${data.error}`)
    } else {
      setMsg(`Assigned ${orderId} to ${driverId}`)
      refreshAll()
    }
  }

  async function handleCopilot(e: React.FormEvent) {
    e.preventDefault()
    if (!question.trim()) return
    setCopilotLoading(true)
    const res = await fetch(`${API}/api/ai/copilot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question })
    })
    const data = await res.json()
    setCopilotAns(`${data.answer} [${data.provider}/${data.toolUsed}]`)
    setCopilotLoading(false)
  }

  const idleDrivers = drivers.filter((d) => d.status === 'idle')

  return (
    <div className="dispatch-layout">
      <div className="panel">
        <div className="card">
          <h3>Zones</h3>
          {zones.map((z) => (
            <div key={z.id} className="row" style={{ justifyContent: 'space-between', marginBottom: 4 }}>
              <span style={{ color: z.color, fontWeight: 600 }}>{z.name}</span>
              <span>
                {z.idle_count}/{z.driver_count} idle · {z.order_count} orders
              </span>
            </div>
          ))}
        </div>

        <div className="card">
          <h3>Create Order</h3>
          <form onSubmit={handleCreateOrder}>
            <input value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder="Customer" />
            <div className="row">
              <input value={pickupLat} onChange={(e) => setPickupLat(e.target.value)} placeholder="Pickup lat" />
              <input value={pickupLng} onChange={(e) => setPickupLng(e.target.value)} placeholder="Pickup lng" />
            </div>
            <div className="row">
              <input value={dropoffLat} onChange={(e) => setDropoffLat(e.target.value)} placeholder="Drop lat" />
              <input value={dropoffLng} onChange={(e) => setDropoffLng(e.target.value)} placeholder="Drop lng" />
            </div>
            <input
              value={deadlineMins}
              onChange={(e) => setDeadlineMins(e.target.value)}
              placeholder="Deadline (mins)"
            />
            <button className="btn primary" type="submit" style={{ width: '100%' }}>
              Create Order
            </button>
          </form>
          {msg && <p style={{ marginTop: 6, color: '#fbbf24', fontSize: 12 }}>{msg}</p>}
        </div>

        <div className="card">
          <h3>Ops Copilot</h3>
          <form onSubmit={handleCopilot}>
            <input
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Which drivers in North Zone will miss their deadline?"
            />
            <button className="btn primary" type="submit" disabled={copilotLoading} style={{ width: '100%' }}>
              {copilotLoading ? 'Asking...' : 'Ask Copilot'}
            </button>
          </form>
          {copilotAns && <p style={{ marginTop: 8, fontSize: 12, lineHeight: 1.4 }}>{copilotAns}</p>}
        </div>

        <div className="card">
          <h3>Incidents ({incidents.length})</h3>
          {incidents.slice(0, 6).map((inc) => (
            <div key={inc.id} style={{ borderBottom: '1px solid #334155', paddingBottom: 6, marginBottom: 6 }}>
              <strong>{inc.type}</strong> (+{inc.expected_delay_min}m) · {inc.driver_id || 'fleet'}
              <div style={{ fontSize: 12, color: '#94a3b8' }}>{inc.location_text}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="map-wrap">
        <div className="map-badge">
          {connected ? 'Live' : 'Reconnecting...'} · {drivers.length} drivers · lag ~{latencyMs}ms
          {selectedDriver && ` · Selected: ${selectedDriver} (30m trail + route)`}
        </div>
        <div ref={mapRef} style={{ width: '100%', height: '100%' }} />
      </div>

      <div className="panel">
        <div className="card">
          <h3>Orders ({orders.length})</h3>
          {orders.map((o) => (
            <div key={o.id} style={{ borderBottom: '1px solid #334155', paddingBottom: 8, marginBottom: 8 }}>
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <strong>{o.id}</strong>
                <span className={`pill ${o.status}`}>{o.status}</span>
              </div>
              <div style={{ fontSize: 12, color: '#94a3b8', margin: '4px 0' }}>
                {o.customer_name} · {o.zone_id || 'city'} · {o.driver_id || 'unassigned'}
                {o.eta_minutes ? ` · ETA ${o.eta_minutes}m` : ''}
              </div>
              {o.status === 'created' && (
                <>
                  <div className="row">
                    <select
                      value={assignPick[o.id] || ''}
                      onChange={(e) => setAssignPick({ ...assignPick, [o.id]: e.target.value })}
                    >
                      <option value="">Pick idle driver...</option>
                      {idleDrivers.map((d) => (
                        <option key={d.id} value={d.id}>
                          {d.id} ({d.zone_id || 'city'})
                        </option>
                      ))}
                    </select>
                    <button
                      className="btn primary"
                      disabled={!assignPick[o.id]}
                      onClick={() => handleAssign(o.id, assignPick[o.id])}
                    >
                      Assign
                    </button>
                  </div>
                  <button
                    className="btn"
                    style={{ width: '100%', marginTop: 4 }}
                    onClick={() => handleSuggest(o.id)}
                  >
                    AI Top 3 Suggestions
                  </button>
                  {suggestions[o.id] && (
                    <div style={{ marginTop: 6, fontSize: 12 }}>
                      {suggestions[o.id].map((s) => (
                        <div
                          key={s.driverId}
                          className="row"
                          style={{ justifyContent: 'space-between', marginBottom: 4 }}
                        >
                          <span>
                            <strong>{s.driverId}</strong>: {s.reason}
                          </span>
                          <button className="btn success" onClick={() => handleAssign(o.id, s.driverId)}>
                            Use
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
