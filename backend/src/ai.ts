import { pool, logEvent } from './db.js'
import { getRoute, haversineMeters } from './osrm.js'
import type { BroadcastFn } from './orders.js'

const GEMINI_KEY = process.env.GEMINI_API_KEY || ''
const GROQ_KEY = process.env.GROQ_API_KEY || ''

const suggestionCache = new Map<string, { ts: number; data: any }>()

async function callGemini(body: Record<string, unknown>) {
  if (!GEMINI_KEY) return null
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${GEMINI_KEY}`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000)
  })
  if (!res.ok) return null
  return (await res.json()) as any
}

async function callGroq(messages: any[], tools?: any[], jsonMode = false) {
  if (!GROQ_KEY) return null
  const body: any = {
    model: 'openai/gpt-oss-20b',
    messages,
    temperature: 0.1
  }
  if (tools) body.tools = tools
  if (jsonMode) body.response_format = { type: 'json_object' }

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${GROQ_KEY}`
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000)
  })
  if (!res.ok) return null
  return (await res.json()) as any
}

async function runTool(name: string, args: Record<string, any>): Promise<any> {
  if (name === 'drivers_in_zone') {
    const zone = String(args.zone || '').toLowerCase()
    const { rows } = await pool.query(
      `SELECT d.id, d.name, d.status, d.lat, d.lng, z.name AS zone_name
       FROM drivers d
       LEFT JOIN zones z ON z.id = d.zone_id
       WHERE ($1 = '' OR LOWER(z.id) = $1 OR LOWER(z.name) LIKE '%' || $1 || '%')
       ORDER BY d.id
       LIMIT 60`,
      [zone]
    )
    return { count: rows.length, drivers: rows }
  }

  if (name === 'orders_at_risk') {
    const zone = String(args.zone || '').toLowerCase()
    const { rows } = await pool.query(
      `SELECT o.id, o.customer_name, o.status, o.driver_id, o.eta_minutes, o.deadline,
              ROUND(EXTRACT(EPOCH FROM (o.deadline - NOW())) / 60)::int AS mins_to_deadline,
              z.name AS zone_name
       FROM orders o
       LEFT JOIN zones z ON z.id = o.zone_id
       WHERE o.status IN ('created', 'assigned', 'picked_up')
         AND ($1 = '' OR LOWER(z.id) = $1 OR LOWER(z.name) LIKE '%' || $1 || '%')
       ORDER BY o.deadline ASC`,
      [zone]
    )
    const atRisk = rows.filter(
      (r) => r.mins_to_deadline <= 15 || (r.eta_minutes != null && r.eta_minutes > r.mins_to_deadline)
    )
    return { totalActive: rows.length, atRiskCount: atRisk.length, atRisk }
  }

  if (name === 'zone_summary') {
    const { rows } = await pool.query(`
      SELECT z.id, z.name,
        (SELECT COUNT(*)::int FROM drivers d WHERE d.zone_id = z.id) AS total_drivers,
        (SELECT COUNT(*)::int FROM drivers d WHERE d.zone_id = z.id AND d.status = 'idle') AS idle_drivers,
        (SELECT COUNT(*)::int FROM orders o WHERE o.zone_id = z.id AND o.status != 'delivered') AS active_orders
      FROM zones z
      ORDER BY z.name
    `)
    return { zones: rows }
  }

  if (name === 'active_incidents') {
    const { rows } = await pool.query(
      `SELECT id, driver_id, order_id, type, location_text, expected_delay_min, created_at
       FROM incidents
       ORDER BY created_at DESC
       LIMIT 15`
    )
    return { incidents: rows }
  }

  if (name === 'driver_status') {
    const driverId = String(args.driver_id || '').toUpperCase()
    const { rows } = await pool.query(
      `SELECT d.id, d.name, d.status, d.lat, d.lng, d.zone_id, d.last_seen,
              o.id AS order_id, o.status AS order_status, o.eta_minutes, o.deadline
       FROM drivers d
       LEFT JOIN orders o ON o.driver_id = d.id AND o.status IN ('assigned', 'picked_up')
       WHERE d.id = $1`,
      [driverId]
    )
    return { driver: rows[0] || null }
  }

  return { error: `Unknown tool ${name}` }
}

const TOOL_DECLS = [
  {
    name: 'drivers_in_zone',
    description: 'List drivers currently in a delivery zone (north, south, east, west, or empty for all)',
    parameters: {
      type: 'object',
      properties: { zone: { type: 'string' } }
    }
  },
  {
    name: 'orders_at_risk',
    description: 'Find active orders likely to miss their deadline in a zone or across the fleet',
    parameters: {
      type: 'object',
      properties: { zone: { type: 'string' } }
    }
  },
  {
    name: 'zone_summary',
    description: 'Get driver and active order counts per delivery zone',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'active_incidents',
    description: 'List recent driver-reported incidents and delays',
    parameters: { type: 'object', properties: {} }
  },
  {
    name: 'driver_status',
    description: 'Get live status and current order for a specific driver ID like DRV-01',
    parameters: {
      type: 'object',
      properties: { driver_id: { type: 'string' } },
      required: ['driver_id']
    }
  }
]

export async function askCopilot(question: string) {
  const sysPrompt =
    'You are a fleet dispatch ops copilot. Only state facts returned by tools. Never invent driver IDs, order IDs, or ETAs. Keep answers concise.'

  // try Gemini function calling first
  const g1 = await callGemini({
    systemInstruction: { parts: [{ text: sysPrompt }] },
    contents: [{ role: 'user', parts: [{ text: question }] }],
    tools: [{ functionDeclarations: TOOL_DECLS }]
  })

  if (g1?.candidates?.[0]?.content?.parts) {
    const parts = g1.candidates[0].content.parts
    const fnCall = parts.find((p: any) => p.functionCall)?.functionCall
    if (fnCall) {
      const toolResult = await runTool(fnCall.name, fnCall.args || {})
      const g2 = await callGemini({
        systemInstruction: { parts: [{ text: sysPrompt }] },
        contents: [
          { role: 'user', parts: [{ text: question }] },
          { role: 'model', parts: [{ functionCall: fnCall }] },
          { role: 'function', parts: [{ functionResponse: { name: fnCall.name, response: toolResult } }] }
        ]
      })
      const text = g2?.candidates?.[0]?.content?.parts?.map((p: any) => p.text).join('')
      if (text) {
        return { answer: text, provider: 'gemini', toolUsed: fnCall.name, data: toolResult }
      }
    }
  }

  // backup: Groq tool calling
  const groqTools = TOOL_DECLS.map((t) => ({ type: 'function', function: t }))
  const gr1 = await callGroq(
    [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: question }
    ],
    groqTools
  )
  const grMsg = gr1?.choices?.[0]?.message
  if (grMsg?.tool_calls?.[0]) {
    const tc = grMsg.tool_calls[0]
    const args = JSON.parse(tc.function.arguments || '{}')
    const toolResult = await runTool(tc.function.name, args)
    const gr2 = await callGroq([
      { role: 'system', content: sysPrompt },
      { role: 'user', content: question },
      grMsg,
      { role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: JSON.stringify(toolResult) }
    ])
    const text = gr2?.choices?.[0]?.message?.content
    if (text) {
      return { answer: text, provider: 'groq', toolUsed: tc.function.name, data: toolResult }
    }
  }

  // deterministic fallback when no API key is set or both rate-limit
  const q = question.toLowerCase()
  const zoneMatch = ['north', 'south', 'east', 'west'].find((z) => q.includes(z)) || ''
  const drvMatch = question.match(/DRV-\d+/i)

  if (drvMatch) {
    const data = await runTool('driver_status', { driver_id: drvMatch[0] })
    if (!data.driver) {
      return { answer: `No driver found with ID ${drvMatch[0]}.`, provider: 'fallback', toolUsed: 'driver_status', data }
    }
    const d = data.driver
    return {
      answer: `${d.id} (${d.name}) is ${d.status} in ${d.zone_id || 'unknown'} zone.${d.order_id ? ` Active order: ${d.order_id} (${d.order_status}, ETA ${d.eta_minutes}m).` : ''}`,
      provider: 'fallback',
      toolUsed: 'driver_status',
      data
    }
  }

  if (q.includes('deadline') || q.includes('miss') || q.includes('late') || q.includes('risk')) {
    const data = await runTool('orders_at_risk', { zone: zoneMatch })
    if (data.atRiskCount === 0) {
      return {
        answer: `No orders are currently at risk of missing their deadline${zoneMatch ? ` in ${zoneMatch} zone` : ''}.`,
        provider: 'fallback',
        toolUsed: 'orders_at_risk',
        data
      }
    }
    const lines = data.atRisk
      .slice(0, 5)
      .map((r: any) => `${r.id} (${r.driver_id || 'unassigned'}, ETA ${r.eta_minutes ?? '?'}m, deadline in ${r.mins_to_deadline}m)`)
    return {
      answer: `${data.atRiskCount} order(s) at risk${zoneMatch ? ` in ${zoneMatch} zone` : ''}: ${lines.join('; ')}.`,
      provider: 'fallback',
      toolUsed: 'orders_at_risk',
      data
    }
  }

  if (q.includes('incident') || q.includes('delay') || q.includes('traffic')) {
    const data = await runTool('active_incidents', {})
    return {
      answer:
        data.incidents.length === 0
          ? 'No incidents reported yet.'
          : `${data.incidents.length} recent incident(s). Latest: ${data.incidents[0].type} at ${data.incidents[0].location_text} (+${data.incidents[0].expected_delay_min}m).`,
      provider: 'fallback',
      toolUsed: 'active_incidents',
      data
    }
  }

  const data = await runTool('zone_summary', {})
  const summary = data.zones
    .map((z: any) => `${z.name}: ${z.idle_drivers}/${z.total_drivers} idle, ${z.active_orders} active orders`)
    .join(' | ')
  return { answer: summary, provider: 'fallback', toolUsed: 'zone_summary', data }
}

export async function getDispatchSuggestions(orderId: string, useLlm = true) {
  const cached = suggestionCache.get(orderId)
  if (cached && Date.now() - cached.ts < 15_000) {
    return cached.data
  }

  const ordRes = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId])
  if (ordRes.rowCount === 0) return null
  const ord = ordRes.rows[0]

  const { rows: idleDrivers } = await pool.query(
    `SELECT d.id, d.name, d.lat, d.lng, d.zone_id, d.status,
            ST_Distance(d.geom::geography, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) AS dist_m
     FROM drivers d
     WHERE d.status = 'idle'
     ORDER BY dist_m ASC
     LIMIT 8`,
    [ord.pickup_lng, ord.pickup_lat]
  )

  const minsToDeadline = Math.max(1, (new Date(ord.deadline).getTime() - Date.now()) / 60_000)
  const dropRoute = await getRoute(ord.pickup_lat, ord.pickup_lng, ord.dropoff_lat, ord.dropoff_lng)
  const dropMins = dropRoute.durationSeconds / 60

  const scored = []
  for (const d of idleDrivers) {
    const pickupRoute = await getRoute(d.lat, d.lng, ord.pickup_lat, ord.pickup_lng)
    const pickupMins = pickupRoute.durationSeconds / 60
    const totalEta = Math.round(pickupMins + dropMins)
    const slackMins = Math.round(minsToDeadline - totalEta)
    const sameZone = d.zone_id && d.zone_id === ord.zone_id ? 1 : 0

    // score balances ETA, deadline slack, and keeping drivers inside their home zone
    const score =
      100 -
      pickupMins * 2.5 +
      (slackMins >= 5 ? 15 : slackMins * 2) +
      sameZone * 12

    scored.push({
      driverId: d.id,
      name: d.name,
      zoneId: d.zone_id,
      distanceKm: Number((pickupRoute.distanceMeters / 1000).toFixed(2)),
      pickupMins: Math.round(pickupMins),
      totalEtaMins: totalEta,
      slackMins,
      sameZone: Boolean(sameZone),
      score: Number(score.toFixed(1)),
      reason: `${Number((pickupRoute.distanceMeters / 1000).toFixed(1))} km away, ~${totalEta}m total ETA (${slackMins >= 0 ? `${slackMins}m slack` : `${Math.abs(slackMins)}m late`})${sameZone ? ', same zone' : ''}`
    })
  }

  scored.sort((a, b) => b.score - a.score)
  const top3 = scored.slice(0, 3)

  if (useLlm && top3.length > 0 && (GEMINI_KEY || GROQ_KEY)) {
    const prompt = `Given these top 3 driver candidates for order ${orderId} (deadline in ${Math.round(minsToDeadline)}m), write one short reason per driver using ONLY the numbers provided. Return JSON: {"reasons": {"DRV-XX": "..."}}.\n${JSON.stringify(top3)}`
    let reasons: Record<string, string> | null = null

    const g = await callGemini({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json' }
    })
    const gText = g?.candidates?.[0]?.content?.parts?.[0]?.text
    if (gText) {
      try {
        reasons = JSON.parse(gText).reasons
      } catch {}
    }

    if (!reasons) {
      const gr = await callGroq([{ role: 'user', content: prompt }], undefined, true)
      const grText = gr?.choices?.[0]?.message?.content
      if (grText) {
        try {
          reasons = JSON.parse(grText).reasons
        } catch {}
      }
    }

    if (reasons) {
      for (const item of top3) {
        if (reasons[item.driverId]) item.reason = reasons[item.driverId]
      }
    }
  }

  const result = { orderId, suggestions: top3 }
  suggestionCache.set(orderId, { ts: Date.now(), data: result })
  return result
}

export async function parseVoiceIncident(
  input: { driverId?: string; orderId?: string; text: string },
  broadcast: BroadcastFn
) {
  let parsed = {
    type: 'delay',
    location: 'Unknown location',
    expectedDelayMin: 10
  }

  const prompt = `Extract a delivery incident from this driver note. Return JSON with keys: type (traffic|accident|roadblock|weather|vehicle|other), location (short place name), expectedDelayMin (integer minutes). Note: "${input.text}"`

  const g = await callGemini({
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json' }
  })
  const gText = g?.candidates?.[0]?.content?.parts?.[0]?.text
  if (gText) {
    try {
      const obj = JSON.parse(gText)
      parsed = {
        type: obj.type || 'delay',
        location: obj.location || 'Reported area',
        expectedDelayMin: Math.max(1, Number(obj.expectedDelayMin) || 10)
      }
    } catch {}
  } else {
    const gr = await callGroq([{ role: 'user', content: prompt }], undefined, true)
    const grText = gr?.choices?.[0]?.message?.content
    if (grText) {
      try {
        const obj = JSON.parse(grText)
        parsed = {
          type: obj.type || 'delay',
          location: obj.location || 'Reported area',
          expectedDelayMin: Math.max(1, Number(obj.expectedDelayMin) || 10)
        }
      } catch {}
    } else {
      // simple keyword extraction fallback
      const lower = input.text.toLowerCase()
      const minMatch = lower.match(/(\d+)\s*(min|minute)/)
      const type = lower.includes('accident')
        ? 'accident'
        : lower.includes('traffic') || lower.includes('jam')
        ? 'traffic'
        : lower.includes('rain') || lower.includes('flood')
        ? 'weather'
        : lower.includes('flat') || lower.includes('breakdown')
        ? 'vehicle'
        : 'roadblock'
      parsed = {
        type,
        location: input.text.slice(0, 60),
        expectedDelayMin: minMatch ? Number(minMatch[1]) : 15
      }
    }
  }

  let lat: number | null = null
  let lng: number | null = null
  if (input.driverId) {
    const dRes = await pool.query(`SELECT lat, lng FROM drivers WHERE id = $1`, [input.driverId])
    if (dRes.rows[0]) {
      lat = dRes.rows[0].lat
      lng = dRes.rows[0].lng
    }
  }

  const id = `INC-${Math.floor(1000 + Math.random() * 9000)}`
  const incRes = await pool.query(
    `INSERT INTO incidents (id, driver_id, order_id, type, location_text, lat, lng, expected_delay_min, raw_text)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      id,
      input.driverId || null,
      input.orderId || null,
      parsed.type,
      parsed.location,
      lat,
      lng,
      parsed.expectedDelayMin,
      input.text
    ]
  )

  // bump ETA for the driver's active order and any active order within 3km of the incident
  const affected: string[] = []
  if (input.driverId) {
    const r = await pool.query(
      `UPDATE orders
       SET eta_minutes = COALESCE(eta_minutes, 15) + $1
       WHERE driver_id = $2 AND status IN ('assigned', 'picked_up')
       RETURNING id`,
      [parsed.expectedDelayMin, input.driverId]
    )
    for (const row of r.rows) affected.push(row.id)
  }

  if (lat != null && lng != null) {
    const active = await pool.query(
      `SELECT id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
       FROM orders
       WHERE status IN ('assigned', 'picked_up')`
    )
    for (const o of active.rows) {
      if (affected.includes(o.id)) continue
      const near =
        haversineMeters(lat, lng, o.pickup_lat, o.pickup_lng) < 3000 ||
        haversineMeters(lat, lng, o.dropoff_lat, o.dropoff_lng) < 3000
      if (near) {
        await pool.query(
          `UPDATE orders SET eta_minutes = COALESCE(eta_minutes, 15) + $1 WHERE id = $2`,
          [parsed.expectedDelayMin, o.id]
        )
        affected.push(o.id)
      }
    }
  }

  const incident = incRes.rows[0]
  const ev = await logEvent('incident:created', { incident, affectedOrderIds: affected })
  broadcast('order:event', ev)
  return { incident, affectedOrderIds: affected }
}
