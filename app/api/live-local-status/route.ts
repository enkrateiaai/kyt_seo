import { NextResponse } from 'next/server'
import { liveViewerCount } from '@/lib/viewerTracker'

export const dynamic = 'force-dynamic'

const STUDIO_BASE = process.env.STUDIO_API_URL ?? 'http://100.117.19.15:3500'
const STUDIO_TOKEN = process.env.STUDIO_API_TOKEN ?? ''

type ScheduledJob = { datetime: string; filename: string | null; mode?: string }

export async function GET() {
  // Run Flask + SRS checks in parallel — Flask for scheduled jobs, SRS for active publishers
  // OBS streams bypass Flask entirely, so SRS is the authoritative live source
  const srsBase = process.env.SRS_API_URL ?? STUDIO_BASE.replace(':3500', ':1985')
  // Append _ts to defeat Next.js in-flight fetch deduplication (same URL = shared Response)
  const ts = Date.now()

  const [flaskResult, srsResult] = await Promise.allSettled([
    fetch(`${STUDIO_BASE}/api/stream/status?_ts=${ts}`, {
      cache: 'no-store',
      headers: { Authorization: `Bearer ${STUDIO_TOKEN}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(4000),
    }),
    fetch(`${srsBase}/api/v1/streams/?_ts=${ts}`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
    }),
  ])

  let flaskRunning = false
  let jobs: ScheduledJob[] = []
  if (flaskResult.status === 'fulfilled' && flaskResult.value.ok) {
    try {
      const data = (await flaskResult.value.json()) as { running?: boolean; scheduled?: ScheduledJob[] }
      flaskRunning = !!data.running
      jobs = Array.isArray(data.scheduled) ? data.scheduled : []
    } catch { /* body consumed by concurrent request */ }
  }

  let srsLive = false
  if (srsResult.status === 'fulfilled' && srsResult.value.ok) {
    try {
      const payload = (await srsResult.value.json()) as {
        streams?: Array<{ app?: string; publish?: { active?: boolean } }>
      }
      srsLive = (payload.streams ?? []).some(
        (s) => s.app === 'live' && Boolean(s.publish?.active),
      )
    } catch { /* body consumed by concurrent request */ }
  }

  const live = flaskRunning || srsLive
  const now = Date.now()
  const next =
    jobs
      .map((j) => ({
        at: j.datetime,
        filename: j.filename,
        // mode live = Live-Session ohne Datei, video = Mediathek-Video.
        // Der Mode wird mitgeschickt, damit die Live-Seite Video- und
        // Live-Slots korrekt unterscheiden kann (Catherine 2026-11-30).
        mode: j.mode === 'live' ? 'live' : 'video',
      }))
      .filter((j) => {
        const t = new Date(j.at).getTime()
        return Number.isFinite(t) && t > now
      })
      .sort((a, b) => new Date(a.at).getTime() - new Date(b.at).getTime())[0] ?? null

  if (!live && !next && flaskResult.status === 'rejected' && srsResult.status === 'rejected') {
    return NextResponse.json(
      { live: false, next: null, error: 'upstream_unreachable' },
      { status: 502 },
    )
  }

  return NextResponse.json(
    { live, next, viewers: live ? liveViewerCount() : 0 },
    { headers: { 'cache-control': 'no-store, max-age=0' } },
  )
}
