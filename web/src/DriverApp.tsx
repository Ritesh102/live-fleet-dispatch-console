import { useEffect, useRef, useState } from 'react'
import { io, Socket } from 'socket.io-client'

const API = import.meta.env.VITE_API_URL || 'http://localhost:4000'
const QUEUE_KEY = 'driver_offline_queue_v1'

interface QueuedAction {
  kind: 'gps' | 'status'
  ts: string
  payload: any
}

function loadQueue(): QueuedAction[] {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]')
  } catch {
    return []
  }
}

function saveQueue(q: QueuedAction[]) {
  localStorage.setItem(QUEUE_KEY, JSON.stringify(q))
}

export default function DriverApp() {
  const [driverId, setDriverId] = useState('DRV-01')
  const [takenOver, setTakenOver] = useState(false)
  const [online, setOnline] = useState(navigator.onLine)
  const [queuedCount, setQueuedCount] = useState(loadQueue().length)
  const [offer, setOffer] = useState<{ order: any; leftSec: number } | null>(null)
  const [activeOrder, setActiveOrder] = useState<any | null>(null)
  const [note, setNote] = useState('')
  const [listening, setListening] = useState(false)
  const [log, setLog] = useState<string[]>([])

  const socketRef = useRef<Socket | null>(null)
  const posRef = useRef({ lat: 28.6328, lng: 77.2197, angle: 0 })

  function addLog(text: string) {
    setLog((prev) => [`${new Date().toLocaleTimeString()} ${text}`, ...prev.slice(0, 14)])
  }

  async function flushQueue() {
    const q = loadQueue()
    if (q.length === 0) return

    const gpsBatch = q.filter((x) => x.kind === 'gps').map((x) => x.payload)
    const statusActions = q
      .filter((x) => x.kind === 'status')
      .sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime())

    if (gpsBatch.length > 0 && socketRef.current?.connected) {
      socketRef.current.emit('driver:gps_batch', gpsBatch)
    }

    for (const act of statusActions) {
      await fetch(`${API}/api/orders/${act.payload.orderId}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: act.payload.status })
      })
    }

    saveQueue([])
    setQueuedCount(0)
    addLog(`Synced ${q.length} queued offline update(s) in order`)
  }

  useEffect(() => {
    const onOnline = () => {
      setOnline(true)
      addLog('Back online')
      flushQueue()
    }
    const onOffline = () => {
      setOnline(false)
      addLog('Offline mode — queueing GPS and status updates locally')
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
    }
  }, [])

  useEffect(() => {
    const socket = io(API, { transports: ['websocket'] })
    socketRef.current = socket

    socket.on('connect', () => {
      if (takenOver) {
        socket.emit('driver:takeover', { driverId })
        flushQueue()
      }
    })

    return () => {
      if (takenOver) socket.emit('driver:release', { driverId })
      socket.disconnect()
    }
  }, [takenOver, driverId])

  useEffect(() => {
    const socket = socketRef.current
    if (!socket || !takenOver) return

    const eventName = `driver:${driverId}:offer`
    const onOffer = ({ order, expiresInSec }: { order: any; expiresInSec: number }) => {
      setOffer({ order, leftSec: expiresInSec || 30 })
      addLog(`Received offer for ${order.id}`)
    }
    socket.on(eventName, onOffer)
    return () => {
      socket.off(eventName, onOffer)
    }
  }, [takenOver, driverId])

  useEffect(() => {
    if (!offer) return
    const t = setInterval(() => {
      setOffer((prev) => {
        if (!prev) return null
        if (prev.leftSec <= 1) return null
        return { ...prev, leftSec: prev.leftSec - 1 }
      })
    }, 1000)
    return () => clearInterval(t)
  }, [offer?.order?.id])

  // send 1Hz GPS from this browser tab while taken over
  useEffect(() => {
    if (!takenOver) return
    const t = setInterval(() => {
      posRef.current.angle += 0.08
      posRef.current.lat = 28.6328 + Math.sin(posRef.current.angle) * 0.012
      posRef.current.lng = 77.2197 + Math.cos(posRef.current.angle) * 0.012

      const payload = {
        driverId,
        lat: Number(posRef.current.lat.toFixed(6)),
        lng: Number(posRef.current.lng.toFixed(6)),
        heading: Math.round((posRef.current.angle * 180) / Math.PI) % 360,
        speed: 32,
        source: 'browser',
        ts: new Date().toISOString()
      }

      if (navigator.onLine && socketRef.current?.connected) {
        socketRef.current.emit('driver:gps', payload)
      } else {
        const q = loadQueue()
        q.push({ kind: 'gps', ts: payload.ts, payload })
        saveQueue(q)
        setQueuedCount(q.length)
      }
    }, 1000)
    return () => clearInterval(t)
  }, [takenOver, driverId])

  async function toggleTakeover() {
    if (!takenOver) {
      socketRef.current?.emit('driver:takeover', { driverId })
      setTakenOver(true)
      addLog(`Took over ${driverId}`)
      const res = await fetch(`${API}/api/orders`)
      const all = (await res.json()) as any[]
      const mine = all.find(
        (o) => o.driver_id === driverId && (o.status === 'assigned' || o.status === 'picked_up')
      )
      if (mine) setActiveOrder(mine)
    } else {
      socketRef.current?.emit('driver:release', { driverId })
      setTakenOver(false)
      addLog(`Released ${driverId} back to simulator`)
    }
  }

  async function handleRespond(accept: boolean) {
    if (!offer) return
    const res = await fetch(`${API}/api/orders/${offer.order.id}/respond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ driverId, accept })
    })
    if (res.ok) {
      const ord = await res.json()
      addLog(`${accept ? 'Accepted' : 'Rejected'} ${offer.order.id}`)
      if (accept) setActiveOrder(ord)
      setOffer(null)
    }
  }

  async function handleStatus(status: 'picked_up' | 'delivered') {
    if (!activeOrder) return
    const ts = new Date().toISOString()
    if (!navigator.onLine) {
      const q = loadQueue()
      q.push({ kind: 'status', ts, payload: { orderId: activeOrder.id, status } })
      saveQueue(q)
      setQueuedCount(q.length)
      setActiveOrder(status === 'delivered' ? null : { ...activeOrder, status })
      addLog(`Queued status ${status} while offline`)
      return
    }

    const res = await fetch(`${API}/api/orders/${activeOrder.id}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status })
    })
    if (res.ok) {
      const ord = await res.json()
      addLog(`Order ${activeOrder.id} -> ${status}`)
      setActiveOrder(status === 'delivered' ? null : ord)
    }
  }

  function startVoice() {
    const SR = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    if (!SR) {
      addLog('Web Speech API unavailable in this browser; type note below')
      return
    }
    const rec = new SR()
    rec.lang = 'en-IN'
    rec.onstart = () => setListening(true)
    rec.onend = () => setListening(false)
    rec.onresult = (e: any) => {
      const transcript = e.results?.[0]?.[0]?.transcript || ''
      setNote(transcript)
    }
    rec.start()
  }

  async function sendIncident() {
    if (!note.trim()) return
    const res = await fetch(`${API}/api/incidents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        driverId,
        orderId: activeOrder?.id,
        text: note
      })
    })
    if (res.ok) {
      const data = await res.json()
      addLog(`Incident logged: ${data.incident.type} (+${data.incident.expected_delay_min}m)`)
      setNote('')
    }
  }

  const driverOptions = Array.from({ length: 50 }, (_, i) => `DRV-${String(i + 1).padStart(2, '0')}`)

  return (
    <div className="driver-shell">
      <div className="card">
        <h3>Driver Takeover</h3>
        <div className="row">
          <select value={driverId} disabled={takenOver} onChange={(e) => setDriverId(e.target.value)}>
            {driverOptions.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
          <button className={`btn ${takenOver ? 'danger' : 'primary'}`} onClick={toggleTakeover}>
            {takenOver ? 'Release' : 'Take Over'}
          </button>
        </div>
        <div style={{ fontSize: 12, color: '#94a3b8' }}>
          Network: {online ? 'Online' : 'Offline'} · Queued offline updates: {queuedCount}
        </div>
      </div>

      {offer && (
        <div className="card" style={{ borderColor: '#f59e0b' }}>
          <h3>New Assignment ({offer.leftSec}s left)</h3>
          <p style={{ marginBottom: 8 }}>
            Order <strong>{offer.order.id}</strong> for {offer.order.customer_name}
          </p>
          <div className="row">
            <button className="btn success" style={{ flex: 1 }} onClick={() => handleRespond(true)}>
              Accept
            </button>
            <button className="btn danger" style={{ flex: 1 }} onClick={() => handleRespond(false)}>
              Reject
            </button>
          </div>
        </div>
      )}

      {activeOrder && (
        <div className="card">
          <h3>Active Order: {activeOrder.id}</h3>
          <p style={{ marginBottom: 8 }}>
            Status: <span className={`pill ${activeOrder.status}`}>{activeOrder.status}</span>
          </p>
          <div className="row">
            {activeOrder.status === 'assigned' && (
              <button className="btn primary" style={{ flex: 1 }} onClick={() => handleStatus('picked_up')}>
                Mark Picked Up
              </button>
            )}
            {activeOrder.status === 'picked_up' && (
              <button className="btn success" style={{ flex: 1 }} onClick={() => handleStatus('delivered')}>
                Mark Delivered
              </button>
            )}
          </div>
        </div>
      )}

      <div className="card">
        <h3>Voice Note / Incident</h3>
        <textarea
          rows={3}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Heavy traffic jam near Connaught Place, expect 15 min delay"
        />
        <div className="row">
          <button className="btn" onClick={startVoice}>
            {listening ? 'Listening...' : 'Record Voice'}
          </button>
          <button className="btn primary" style={{ flex: 1 }} onClick={sendIncident}>
            Send Incident
          </button>
        </div>
      </div>

      <div className="card">
        <h3>Activity</h3>
        {log.map((l, idx) => (
          <div key={idx} style={{ fontSize: 12, color: '#cbd5e1', marginBottom: 4 }}>
            {l}
          </div>
        ))}
      </div>
    </div>
  )
}
