'use client'

import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react'

const API = '/api/studio-proxy/api'

// Site color palette — warm parchment / gold
const C = {
  bg: '#FAF7F2',
  surface: '#FDFBF8',
  border: '#DDD5C8',
  borderStrong: '#C4B49A',
  text: '#2C2416',
  muted: '#6B5D4F',
  faint: '#9B8E7E',
  gold: '#D3BC76',
  goldDark: '#B8A15F',
  green: '#4A7C59',
  greenLight: '#EDF5F0',
  red: '#A35050',
  redLight: '#FAF0F0',
  orange: '#C8834E',
}

type FileEntry = { name: string; size: number; mtime: number; duration?: number; yt_uploaded?: boolean; yt_url?: string; yt_video_id?: string }
type StreamStatus = { running: boolean; info?: { filename?: string; started?: string; seekSeconds?: number }; progress?: string; progressSecs?: number; resumeAt?: number; lastInfo?: { filename?: string; seekSeconds?: number }; scheduled: ScheduledJob[] }
type ScheduledJob = { id: string; filename?: string | null; streamKey: string; datetime: string; mode?: 'video' | 'live' }
type HistoryEntry = { datetime: string; filename?: string | null; mode?: 'video' | 'live' }
type StreamStat = { startedAt: number; endedAt: number; durationSeconds: number; viewerCount: number; avgViewSeconds: number; maxViewSeconds: number; peakConcurrent: number }

const HISTORY_KEY = 'kyt_studio_history'
function loadHistory(): HistoryEntry[] {
  try { return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]') } catch { return [] }
}
function persistHistory(entries: HistoryEntry[]) {
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(entries)) } catch {}
}

type SrsStream = { app?: string; name?: string; publish?: { active?: boolean }; clients?: number; video?: { width?: number; height?: number }; recv_bytes?: number; kbps?: { recv_30s?: number; send_30s?: number } }
type SrsClient = {
  id?: string
  ip?: string
  type?: string          // 'hls-play', 'fmle-publish', etc.
  stream?: string
  url?: string
  tcUrl?: string
  pageUrl?: string
  alive?: number         // seconds connected
  send_kbps?: number
  recv_kbps?: number
}
type UploadSession = {
  sessionId: string
  filename: string
  percent: number
  chunksReceived: number
  totalChunks: number
  bytesReceived: number
  totalBytes: number
  speedBps: number
  etaSeconds: number | null
  phase: 'uploading' | 'assembling' | 'converting'
}
type FlaskStatus = {
  pid: number
  uptimeSeconds: number
  ffmpegCount: number
  streamRunning: boolean
  activeUploads: number
  scheduledCount: number
  diskTotal: number
  diskFree: number
  diskUsed: number
  diskUsedPct: number
  lastInfo: { filename?: string }
}
type SlotDef = { date: string; label: string; slot: 1 | 2 | 3 }

function fmt(bytes: number) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function fmtDuration(s: number): string {
  if (!s) return ''
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60)
  if (h > 0) return `${h}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`
  return `${m}:${String(sec).padStart(2,'0')}`
}

// Aufnahmezeit: Start der Aufnahme aus dem Dateinamen 'JJJJ-MM-TT HH-MM-SS'
// (Ortszeit Europe/Berlin). Fallback: mtime der Datei in der Mediathek.
function recTime(f: { name?: string; mtime?: number }): string {
  const m = /(\d{4})-(\d{2})-(\d{2})[ _](\d{2})-(\d{2})/.exec(f.name || '')
  if (m) return `${m[3]}.${m[2]}. ${m[4]}:${m[5]}`
  if (f.mtime) {
    return new Date(f.mtime * 1000).toLocaleString('de-DE', {
      timeZone: 'Europe/Berlin', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
    })
  }
  return '-'
}

function defaultSlotTime(date: string, slot: 1 | 2 | 3): string {
  // Slot 3: Sonntags-Programmslot 20:30 (Europe/Berlin) - feste Zeit.
  if (slot === 3) return '20:30'
  const dow = new Date(date + 'T12:00:00').getDay()
  const isWeekend = dow === 0 || dow === 6
  const baseSlot1 = isWeekend ? '07:00' : '06:30'
  const baseSlot2 = '10:00'

  // Europe/Berlin wall clock (visitor TZ-independent).
  const nowParts = new Date().toLocaleString('en-GB', {
    timeZone: 'Europe/Berlin', hour12: false, hour: '2-digit', minute: '2-digit',
  })
  const [curHStr, curMStr] = nowParts.split(':')
  const curH = parseInt(curHStr, 10)
  const curM = parseInt(curMStr, 10)
  const todayBerlin = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' })
  const isToday = todayBerlin === date

  // Future date: always use base defaults.
  if (!isToday) return slot === 1 ? baseSlot1 : baseSlot2

  // Today: default = baseSlot or (now + 1 min), whichever is later.
  // Gives 1-minute granularity so the user can schedule ad-hoc on the
  // same day (e.g. 10:21 at 10:20).
  const toMin = (s: string) => {
    const [h, m] = s.split(':').map(Number)
    return h * 60 + m
  }
  const slot1Min = Math.max(toMin(baseSlot1), curH * 60 + curM + 1)
  const slot1 = `${String(Math.floor(slot1Min / 60) % 24).padStart(2, '0')}:${String(slot1Min % 60).padStart(2, '0')}`
  if (slot === 1) return slot1

  // Slot 2: baseSlot2 oder (jetzt + 1 Min), das Latere gewinnt.
  const slot2Min = Math.max(toMin(baseSlot2), curH * 60 + curM + 1)
  return `${String(Math.floor(slot2Min / 60) % 24).padStart(2, '0')}:${String(slot2Min % 60).padStart(2, '0')}`
}

function formatJobTime(utcStr: string): string {
  return new Date(utcStr).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' })
}

function slotKey(s: SlotDef): string { return `${s.date}:${s.slot}` }

function isBerlinDST(year: number, month: number, day: number) {
  if (month < 2 || month > 9) return false
  if (month > 2 && month < 9) return true
  const lastDay = new Date(year, month + 1, 0)
  const lastSun = lastDay.getDate() - lastDay.getDay()
  if (month === 2) return day >= lastSun
  return day < lastSun
}

function berlinToUTC(dateStr: string, hour: number, minute: number): Date {
  const [y, m, d] = dateStr.split('-').map(Number)
  const dst = isBerlinDST(y, m - 1, d)
  return new Date(Date.UTC(y, m - 1, d, hour - (dst ? 2 : 1), minute, 0))
}

function baseSlotTime(date: string, slot: 1 | 2 | 3): string {
  if (slot === 3) return '20:30'
  const dow = new Date(date + 'T12:00:00').getDay()
  return slot === 1 ? (dow === 0 || dow === 6 ? '07:00' : '06:30') : '10:00'
}

function buildSlots(): SlotDef[] {
  const slots: SlotDef[] = []
  for (const day of buildDays(14)) {
    slots.push({ date: day.date, label: day.label, slot: 1 })
    slots.push({ date: day.date, label: day.label, slot: 2 })
    // Sonntag: dritter Programmslot 20:30 (nur Sonntage).
    if (day.dow === 0) slots.push({ date: day.date, label: day.label, slot: 3 })
  }
  return slots
}

// Die Kalendertage der Studio-Ansicht (heute + 13 Tage).
function buildDays(count: number): { date: string; label: string; dow: number }[] {
  const DAYS = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa']
  const MONTHS = ['Jan', 'Feb', 'Mär', 'Apr', 'Mai', 'Jun', 'Jul', 'Aug', 'Sep', 'Okt', 'Nov', 'Dez']
  const days: { date: string; label: string; dow: number }[] = []
  // Startdatum in Europe/Berlin - mit dem Browser-Datum verrutschte die
  // Tagesliste an den Tagesgrenzen um einen Tag.
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' })
  const [ty, tm, td] = todayStr.split('-').map(Number)
  const base = Date.UTC(ty, tm - 1, td)
  for (let i = 0; i < count; i++) {
    const d = new Date(base + i * 86400000)
    const pad = (n: number) => String(n).padStart(2, '0')
    const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
    days.push({ date, label: `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`, dow: d.getUTCDay() })
  }
  return days
}

// Ist an diesem Tag abends schon etwas geplant? Dann wird der
// Sonntags-Live-Slot nicht automatisch angelegt.
function hasEveningJob(date: string, jobs: ScheduledJob[]): boolean {
  const dayStart = berlinToUTC(date, 0, 0).getTime()
  const dayEnd = berlinToUTC(date, 23, 59).getTime()
  const eveningStart = berlinToUTC(date, 18, 0).getTime()
  return jobs.some(j => {
    const t = new Date(j.datetime).getTime()
    return t >= dayStart && t <= dayEnd && t >= eveningStart
  })
}

// Merkt sich je Sonntag, was mit dem Live-Standard passiert ist:
// 'live' = selbst angelegt, 'set' = vom User belegt, 'off' = vom User geloescht.
const SUNDAY_LIVE_KEY = 'kyt-sunday-live-slots-v1'
type SundayLiveState = Record<string, 'live' | 'set' | 'off'>

function loadSundayLiveState(): SundayLiveState {
  try { return JSON.parse(localStorage.getItem(SUNDAY_LIVE_KEY) ?? '{}') } catch { return {} }
}

function saveSundayLiveState(state: SundayLiveState) {
  try { localStorage.setItem(SUNDAY_LIVE_KEY, JSON.stringify(state)) } catch {}
}

function markSundayLive(date: string, value: 'live' | 'set' | 'off') {
  const state = loadSundayLiveState()
  if (state[date] === value) return
  state[date] = value
  saveSundayLiveState(state)
}

// Das Datum (Europe/Berlin) eines Zeitstempels als 'YYYY-MM-DD'.
function berlinDayKey(ms: number): string {
  return new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' })
}

// Wie weit ein Job von der Slot-Zeit abweichen darf, damit er dem Slot 3
// (Sonntag 20:30) zugeordnet wird.
const SLOT3_TOLERANCE_MS = 45 * 60 * 1000

function dayJobsFor(slot: SlotDef, jobs: ScheduledJob[]): ScheduledJob[] {
  const dayStart = berlinToUTC(slot.date, 0, 0).getTime()
  const dayEnd = berlinToUTC(slot.date, 23, 59).getTime()
  return jobs
    .filter(j => { const t = new Date(j.datetime).getTime(); return t >= dayStart && t <= dayEnd })
    .sort((a, b) => new Date(a.datetime).getTime() - new Date(b.datetime).getTime())
}

function matchJob(slot: SlotDef, jobs: ScheduledJob[], time: string): ScheduledJob | undefined {
  const dayJobs = dayJobsFor(slot, jobs)
  if (slot.slot === 3) {
    // Slot 3 (Sonntag 20:30): der Job, der am naechsten an der Slot-Zeit
    // liegt - der Live-Job um 20:30 darf nicht in Spalte 1/2 landen, nur
    // weil dort kein Video geplant ist.
    const [hh, mm] = time.split(':').map(Number)
    const slotMs = berlinToUTC(slot.date, hh, mm).getTime()
    return dayJobs
      .filter(j => Math.abs(new Date(j.datetime).getTime() - slotMs) <= SLOT3_TOLERANCE_MS)
      .sort((a, b) =>
        Math.abs(new Date(a.datetime).getTime() - slotMs) - Math.abs(new Date(b.datetime).getTime() - slotMs),
      )[0]
  }
  // Match by proximity (90-min window) so slot 1 is not falsely occupied
  // when only slot 2 has a job.
  const [hh2, mm2] = time.split(':').map(Number)
  const slotMs2 = berlinToUTC(slot.date, hh2, mm2).getTime()
  const SLOT_TOL_MS = 90 * 60 * 1000
  return dayJobs
    .filter(j => Math.abs(new Date(j.datetime).getTime() - slotMs2) <= SLOT_TOL_MS)
    .sort((a, b) =>
      Math.abs(new Date(a.datetime).getTime() - slotMs2) - Math.abs(new Date(b.datetime).getTime() - slotMs2),
    )[0]
}

function ThumbnailImg({ name, size = 48 }: { name: string; size?: number }) {
  return (
    <img src={`${API}/files/${encodeURIComponent(name)}/thumbnail`} alt=""
      style={{ width: size, height: size * 0.56, objectFit: 'cover', borderRadius: 3, flexShrink: 0, background: C.border }}
      onError={e => { (e.target as HTMLImageElement).style.visibility = 'hidden' }} />
  )
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}
function fmtSpeed(bps: number): string {
  if (bps < 1024) return `${Math.round(bps)} B/s`
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`
  return `${(bps / 1024 / 1024).toFixed(1)} MB/s`
}
function fmtEta(s: number | null): string {
  if (s == null) return ''
  if (s < 60) return `${Math.round(s)}s`
  const m = Math.floor(s / 60); const r = Math.round(s % 60)
  if (m < 60) return `${m}m ${r}s`
  const h = Math.floor(m / 60); return `${h}h ${m % 60}m`
}

function UploadBanner({ uploads }: { uploads: UploadSession[] }) {
  const first = uploads[0]
  const phaseLabel: Record<string, string> = {
    uploading: 'lädt hoch',
    assembling: 'baut Datei zusammen',
    converting: 'konvertiert Video',
  }
  const phaseText = phaseLabel[first.phase] || first.phase
  const totalPct = Math.round(uploads.reduce((s, u) => s + u.percent, 0) / uploads.length)
  return (
    <div style={{ background: '#FEF3C7', border: '1px solid #F59E0B', borderRadius: 8, padding: '10px 14px', marginBottom: 16, fontSize: 13, color: '#92400E', display: 'flex', alignItems: 'center', gap: 12 }}>
      <span style={{ fontSize: 18 }}>⏫</span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontWeight: 600 }}>
          Upload läuft: <span style={{ fontFamily: 'monospace' }}>{first.filename}</span> {phaseText} ({first.percent}%)
          {uploads.length > 1 && <span style={{ color: '#B45309' }}> · {uploads.length} Uploads gesamt</span>}
        </div>
        <div style={{ fontSize: 11, color: '#B45309', marginTop: 2 }}>
          {first.phase === 'uploading' && (
            <>
              {fmtBytes(first.bytesReceived)}{first.totalBytes > 0 ? ` / ${fmtBytes(first.totalBytes)}` : ''}
              {' · '}{fmtSpeed(first.speedBps)}
              {first.etaSeconds != null && first.etaSeconds > 0 && <> · ETA {fmtEta(first.etaSeconds)}</>}
            </>
          )}
          {first.phase === 'assembling' && 'Chunks werden zusammengefügt …'}
          {first.phase === 'converting' && 'Video wird für Streaming konvertiert (ffmpeg) …'}
          {' · Video-Wiedergabe kann währenddessen eingeschränkt sein'}
        </div>
        {uploads.length > 1 && (
          <div style={{ height: 4, background: '#FCD34D', borderRadius: 2, marginTop: 6, overflow: 'hidden' }}>
            <div style={{ height: '100%', background: '#B45309', width: `${Math.min(100, totalPct)}%`, transition: 'width .5s' }} />
          </div>
        )}
      </div>
    </div>
  )
}

function fmtUptime(s: number): string {
  if (!s || s < 0) return '—'
  if (s < 60) return `${Math.round(s)}s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`
  const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60)
  if (h < 24) return `${h}h ${m}m`
  const d = Math.floor(h / 24); return `${d}d ${h % 24}h`
}
function Stat({ label, value, sub, accent, truncate }: {
  label: string; value: string; sub?: string; accent?: string; truncate?: boolean
}) {
  return (
    <div style={{ padding: '8px 10px', background: C.bg, border: `1px solid ${C.border}`, borderRadius: 5 }}>
      <div style={{ fontSize: 9, fontWeight: 700, letterSpacing: 0.8, textTransform: 'uppercase' as const, color: C.faint, marginBottom: 3 }}>{label}</div>
      <div style={{ fontSize: 13, fontWeight: 600, color: accent || C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: truncate ? 'nowrap' : 'normal' }}>{value}</div>
      {sub && <div style={{ fontSize: 10, color: C.faint, marginTop: 2 }}>{sub}</div>}
    </div>
  )
}

function ActionBtn({ label, busy, disabled, danger, onClick }: {
  label: string; busy?: boolean; disabled?: boolean; danger?: boolean; onClick: () => void
}) {
  return (
    <button onClick={onClick} disabled={disabled}
      style={{
        padding: '7px 12px', fontSize: 12, fontWeight: 600,
        background: busy ? C.faint : danger ? C.redLight : C.bg,
        color: busy ? C.surface : danger ? C.red : C.text,
        border: `1px solid ${busy ? C.faint : danger ? C.red : C.border}`,
        borderRadius: 4, cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled && !busy ? 0.5 : 1,
      }}>
      {busy ? '…' : label}
    </button>
  )
}

function LiveMonitorIframe({ liveKey }: { liveKey: number }) {
  return (
    <div style={{ position: 'relative', width: '100%', aspectRatio: '16/9', borderRadius: 5, overflow: 'hidden', background: '#000' }}>
      <iframe
        key={liveKey}
        src={`/live-local/widget?_ts=${liveKey}`}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 'none' }}
        allow="autoplay; fullscreen"
        allowFullScreen
      />
    </div>
  )
}

// Live-Uhr: zeigt die aktuelle Zeit in Europe/Berlin (alle Slot-Zeiten im
// Studio sind Berliner Zeit) und zum Vergleich die UTC-Zeit des Servers.
function BerlinClock() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])
  const fmt = (tz: string, opts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('de-DE', { timeZone: tz, hourCycle: 'h23', ...opts }).format(now)
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
      <span style={{ fontSize: 17, fontWeight: 700, color: C.text, fontVariantNumeric: 'tabular-nums' }}>
        {fmt('Europe/Berlin', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
      </span>
      <span style={{ fontSize: 11, fontWeight: 700, color: C.muted, letterSpacing: 0.6 }}>BERLIN</span>
      <span style={{ fontSize: 12, color: C.faint, fontVariantNumeric: 'tabular-nums' }}>
        {fmt('UTC', { hour: '2-digit', minute: '2-digit', second: '2-digit' })} UTC
      </span>
      <span style={{ fontSize: 11, color: C.faint }}>
        {fmt('Europe/Berlin', { weekday: 'short', day: '2-digit', month: '2-digit' })}
      </span>
    </div>
  )
}

export default function StudioClient() {
  const [files, setFiles] = useState<FileEntry[]>([])

  // video_id -> true if confirmed missing on YouTube via /api/youtube/validate.
  // Loaded once on mount so icons reflect deletions made directly in YouTube Studio.
  const [ytDeleted, setYtDeleted] = useState<Record<string, true>>({})
  // Stable per-video number: #1 = oldest (by mtime), #N = newest.
  // Computed once per files change so adding a new video only gives the new
  // video a new number; existing videos keep their existing numbers.
  const stableNumber = useMemo(() => {
    const sorted = [...files].sort((a, b) => a.mtime - b.mtime)
    const m = new Map<string, number>()
    sorted.forEach((f, i) => m.set(f.name, i + 1))
    return m
  }, [files])
  const [status, setStatus] = useState<StreamStatus>({ running: false, scheduled: [] })
  const [statusLoaded, setStatusLoaded] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [uploadPct, setUploadPct] = useState(0)
  const [msg, setMsg] = useState('')
  const [preview, setPreview] = useState<string | null>(null)
  const [drag, setDrag] = useState(false)
  const [assigning, setAssigning] = useState<SlotDef | null>(null)
  const [conflictFile, setConflictFile] = useState<{ file: File; name: string } | null>(null)
  const [directApi, setDirectApi] = useState<{ url: string; token: string } | null>(null)
  const [slotTimes, setSlotTimes] = useState<Record<string, string>>({})
  const [seekDraft, setSeekDraft] = useState<number | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  // Beim Loeschen eines kommenden Slots erst nachfragen: loeschen oder live?
  const [slotDeleteAsk, setSlotDeleteAsk] = useState<{
    jobId: string
    datetime: string
    when: string
    isLive: boolean
  } | null>(null)
  const [videoKey, setVideoKey] = useState(0)
  const [liveKey, setLiveKey] = useState(() => Date.now())
  const [statusError, setStatusError] = useState(false)
  const [streamLog, setStreamLog] = useState<string[]>([])
  const [srsStreams, setSrsStreams] = useState<SrsStream[]>([])
  const [srsClients, setSrsClients] = useState<SrsClient[]>([])
  const srsLive = useMemo(() => srsStreams.some(s => s.publish?.active), [srsStreams])
  const [showDiag, setShowDiag] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [otherUploads, setOtherUploads] = useState<UploadSession[]>([])
  const [flaskStatus, setFlaskStatus] = useState<FlaskStatus | null>(null)
  const [flaskBusy, setFlaskBusy] = useState<string | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  const [history, setHistory] = useState<HistoryEntry[]>([])
  const [streamStats, setStreamStats] = useState<StreamStat[]>([])
  const [liveViewers, setLiveViewers] = useState(0)
  const [autoFillN, setAutoFillN] = useState(3)
  const [autoFillDays, setAutoFillDays] = useState(7)
  const [autoFilling, setAutoFilling] = useState(false)
  // Gewichtete Auswahl: neuere Videos deutlich haeufiger, aeltere bleiben moeglich.
  const [autoFillWeighted, setAutoFillWeighted] = useState(true)
  // 05:00-Routine: darf sie die Videos der Slots taeglich neu auswuerfeln?
  // Standard: NEIN - der 05:00-Job repariert dann nur kaputte Slots.
  const [dailyReplan, setDailyReplan] = useState(false)
  const [dailyReplanBusy, setDailyReplanBusy] = useState(false)
  const ownSessionIdRef = useRef<string>('')
  const fileInputRef = useRef<HTMLInputElement>(null)
  const slots = buildSlots()

  // responsive: matches mobile breakpoint
  const [isMobile, setIsMobile] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 768px)')
    const apply = () => setIsMobile(mq.matches)
    apply()
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [])

  const getSlotTime = useCallback((s: SlotDef) =>
    slotTimes[slotKey(s)] ?? defaultSlotTime(s.date, s.slot), [slotTimes])

  const flash = (m: string, persist = false) => { setMsg(m); setTimeout(() => setMsg(''), persist ? 12000 : 4000) }
  const flashPersist = (m: string) => { setMsg(m); setTimeout(() => setMsg(''), 12000) }

  function addHistory(entry: HistoryEntry) {
    setHistory(prev => {
      const next = [entry, ...prev.filter(h => h.datetime !== entry.datetime)]
      persistHistory(next)
      return next
    })
  }
  function removeHistory(datetime: string) {
    setHistory(prev => {
      const next = prev.filter(h => h.datetime !== datetime)
      persistHistory(next)
      return next
    })
  }
  // Backfill Verlauf from the studio's /api/stream-stats endpoint, which has
  // every past run (up to ~200 records). Merges into localStorage as a write-
  // through cache so the Verlauf survives browser wipes / new devices.
  async function backfillHistory(): Promise<void> {
    try {
      const r = await fetch('/api/stream-stats', { cache: 'no-store' })
      if (!r.ok) return
      const d = await r.json() as { records?: Array<{
        startedAt: number; filename?: string; streamKey?: string
      }> }
      const records = d.records ?? []
      const fromStats: HistoryEntry[] = records.map((rec) => ({
        datetime: new Date(rec.startedAt).toISOString(),
        filename: rec.filename ?? null,
        mode: rec.filename ? 'video' : 'live',
      }))
      const cached = loadHistory()
      const byDt = new Map<string, HistoryEntry>()
      for (const h of [...fromStats, ...cached]) byDt.set(h.datetime, h)
      const merged = Array.from(byDt.values())
        .sort((a, b) => new Date(b.datetime).getTime() - new Date(a.datetime).getTime())
      if (merged.length === 0) return
      persistHistory(merged)
      setHistory(merged)
    } catch {
      /* keep local cache as-is */
    }
  }
  const pastHistory = useMemo(() =>
    history
      .filter(h => new Date(h.datetime).getTime() < Date.now())
      .sort((a, b) => new Date(b.datetime).getTime() - new Date(a.datetime).getTime()),
    [history]
  )

  // Centralized API helper. Returns { ok, data, status, error } so callers can
  // decide what to do. NEVER throws: both network errors and non-OK responses
  // are captured and exposed via .error + console.error so users can copy them
  // from DevTools when something goes wrong.
  async function apiCall(
    path: string,
    init: RequestInit = {},
  ): Promise<{ ok: boolean; data: any; status: number; error: string }> {
    const url = path.startsWith('http') ? path : `${API}${path}`
    const method = init.method || 'GET'
    let r: Response
    try {
      r = await fetch(url, init)
    } catch (e: any) {
      const msg = (e && e.message) || String(e) || 'Unbekannter Netzwerkfehler'
      console.error(`[apiCall ${method} ${path}] Netzwerkfehler: ${msg}`, e)
      return { ok: false, data: null, status: 0, error: `Netzwerkfehler: ${msg}` }
    }
    let text = ''
    try { text = await r.text() } catch { /* ignore body read errors */ }
    let data: any = null
    if (text) {
      try { data = JSON.parse(text) } catch { /* not JSON, leave data null and keep raw text */ }
    }
    if (!r.ok) {
      // Try to extract a useful error message from common shapes
      const serverMsg =
        (data && (data.error || data.message || data.detail)) ||
        (text && text.length < 300 ? text : '') ||
        r.statusText || 'Unbekannt'
      const error = `${r.status} ${serverMsg}`.trim()
      console.error(`[apiCall ${method} ${path}] ${error}`, { status: r.status, body: text, data })
      return { ok: false, data, status: r.status, error }
    }
    return { ok: true, data, status: r.status, error: '' }
  }

  const loadFiles = useCallback(async () => {
    const r = await fetch(`${API}/files`); if (r.ok) setFiles(await r.json())
  }, [])


  // Ask the SRS backend to verify each registry entry is still on YouTube.
  // Marks video_ids that no longer exist so the UI can grey out their icons.
  // Re-runs after uploads complete so newly-uploaded videos are confirmed live.
  const validateYoutubeRegistry = useCallback(async () => {
    try {
      const r = await fetch(`${API}/youtube/validate`, { method: 'POST' })
      if (!r.ok) {
        // missing_scope or auth error — clear known set so icons fall back to local state
        if (r.status === 403 || r.status === 401) setYtDeleted({})
        return
      }
      const d = await r.json()
      const next: Record<string, true> = {}
      for (const vid of Object.keys(d.results ?? {})) {
        if (d.results[vid] === false) next[vid] = true
      }
      setYtDeleted(next)
    } catch {}
  }, [])

  const loadStatus = useCallback(async () => {
    try {
      const r = await fetch(`${API}/stream/status`)
      if (r.ok) { setStatus(await r.json()); setStatusError(false); setStatusLoaded(true) } else setStatusError(true)
    } catch { setStatusError(true) }
  }, [])

  // Sonntags-Slot 3 (20:30) ist standardmaessig "live". Beim Oeffnen des
  // Studios wird der Live-Slot automatisch angelegt, wenn dort abends noch
    // nichts geplant ist - ein Video aus der Mediathek ersetzt ihn jederzeit.
  const sundayEnsuringRef = useRef(false)

  const postLiveJob = useCallback(async (utcDate: Date): Promise<boolean> => {
    try {
      const r = await fetch(`${API}/stream/schedule`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'live', streamKey: 'live', datetime: utcDate.toISOString() }),
      })
      return r.ok
    } catch { return false }
  }, [])

  const ensureSundayLiveSlots = useCallback(async () => {
    if (!statusLoaded) return
    if (sundayEnsuringRef.current) return
    sundayEnsuringRef.current = true
    try {
      const state = loadSundayLiveState()
      let changed = false
      for (const day of buildDays(14).filter(d => d.dow === 0)) {
        if (state[day.date]) continue
        const t = defaultSlotTime(day.date, 3)
        const [hh, mm] = t.split(':').map(Number)
        const utcDate = berlinToUTC(day.date, hh, mm)
        if (utcDate.getTime() < Date.now()) continue
        if (hasEveningJob(day.date, status.scheduled)) { state[day.date] = 'set'; changed = true; continue }
        if (await postLiveJob(utcDate)) { state[day.date] = 'live'; changed = true }
      }
      if (changed) { saveSundayLiveState(state); loadStatus() }
    } finally { sundayEnsuringRef.current = false }
  }, [statusLoaded, status.scheduled, postLiveJob, loadStatus])

  useEffect(() => { ensureSundayLiveSlots() }, [ensureSundayLiveSlots])

  const loadDiag = useCallback(async () => {
    const [logR, srsR] = await Promise.allSettled([
      fetch(`${API}/stream/log`),
      fetch(`${API}/srs/info`),
    ])
    if (logR.status === 'fulfilled' && logR.value.ok) {
      const d = await logR.value.json()
      setStreamLog(d.lines ?? [])
    }
    if (srsR.status === 'fulfilled' && srsR.value.ok) {
      const d = await srsR.value.json()
      setSrsStreams(d.streams ?? [])
      setSrsClients(d.clients ?? [])
    }
  }, [])

  useEffect(() => {
    setHistory(loadHistory())
    backfillHistory()
  }, [])

  // Flag-Status der 05:00-Routine laden (AN = Videos werden taeglich neu belegt).
  useEffect(() => {
    async function loadDailyReplan() {
      try {
        const r = await fetch('/api/studio/daily-replan')
        if (r.ok) { const d = await r.json(); setDailyReplan(!!d.enabled) }
      } catch {}
    }
    loadDailyReplan()
  }, [])

  useEffect(() => {
    async function loadStreamStats() {
      try {
        const r = await fetch('/api/stream-stats')
        if (r.ok) { const d = await r.json(); setStreamStats(d.records ?? []) }
      } catch {}
    }
    loadStreamStats()
  }, [])

  useEffect(() => {
    loadFiles(); loadStatus(); validateYoutubeRegistry()
    const id = setInterval(async () => {
      await loadStatus()
      // Piggyback live viewer count every 5s while live
      try {
        const r = await fetch('/api/live-local-status?_ts=' + Date.now(), { cache: 'no-store' })
        if (r.ok) { const d = await r.json(); setLiveViewers(d.viewers ?? 0) }
      } catch {}
    }, 5000)
    return () => clearInterval(id)
  }, [loadFiles, loadStatus])

  // Always poll SRS info for live player — faster when diag panel open
  useEffect(() => {
    loadDiag()
    const id = setInterval(loadDiag, showDiag ? 3000 : 5000)
    return () => clearInterval(id)
  }, [showDiag, loadDiag])

  const loadUploads = useCallback(async () => {
    try {
      const url = directApi ? `${directApi.url}/api/upload/status` : `${API}/upload/status`
      const headers: Record<string, string> = directApi ? { Authorization: `Bearer ${directApi.token}` } : {}
      const r = await fetch(url, { headers })
      if (!r.ok) return
      const d = await r.json()
      const own = ownSessionIdRef.current
      const others = (d.uploads ?? []).filter((u: UploadSession) => u.sessionId !== own)
      setOtherUploads(others)
    } catch {
      /* swallow; transient errors are fine */
    }
  }, [directApi])

  useEffect(() => {
    loadUploads()
    const id = setInterval(loadUploads, 3000)
    return () => clearInterval(id)
  }, [loadUploads])

  const loadFlaskStatus = useCallback(async () => {
    const res = await apiCall('/flask/status')
    if (res.ok) setFlaskStatus(res.data)
  }, [])

  useEffect(() => {
    loadFlaskStatus()
    const id = setInterval(loadFlaskStatus, 5000)
    return () => clearInterval(id)
  }, [loadFlaskStatus])

  useEffect(() => {
    fetch('/api/studio/direct')
      .then(r => r.ok ? r.json() : null)
      .then(async (cfg: { url: string; token: string } | null) => {
        if (!cfg?.url || !cfg?.token) return
        try {
          const r = await fetch(`${cfg.url}/api/health`, {
            headers: { Authorization: `Bearer ${cfg.token}` },
            signal: AbortSignal.timeout(3000),
          })
          if (r.ok) setDirectApi(cfg)
        } catch { /* not on Tailscale */ }
      })
      .catch(() => {})
  }, [])

  async function doUpload(file: File, overwrite = false) {
    setUploading(true); setUploadPct(0)
    const CHUNK = 5 * 1024 * 1024
    const total = Math.max(1, Math.ceil(file.size / CHUNK))
    const uploadUrl = directApi ? `${directApi.url}/api/upload/chunk` : `${API}/upload/chunk`
    const authHeader: Record<string, string> = directApi ? { Authorization: `Bearer ${directApi.token}` } : {}
    // Generate a fresh session id so other viewers can identify (and filter out)
    // this upload when polling /api/upload/status. Reused across all chunks of
    // this file; cleared when upload finishes.
    const sessionId = (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2))
    ownSessionIdRef.current = sessionId
    try {
      for (let i = 0; i < total; i++) {
        const fd = new FormData()
        fd.append('file', file.slice(i * CHUNK, (i + 1) * CHUNK), file.name)
        fd.append('filename', file.name)
        fd.append('chunk_index', String(i))
        fd.append('total_chunks', String(total))
        fd.append('file_size', String(file.size))
        fd.append('session_id', sessionId)
        if (overwrite) fd.append('overwrite', 'true')
        const res = await fetch(uploadUrl, { method: 'POST', body: fd, headers: authHeader })
        if (res.status === 409) {
          const data = await res.json()
          if (data.conflict) { setConflictFile({ file, name: data.name }); return }
        }
        if (!res.ok) { flash(`Fehler: ${res.status}`); return }
        setUploadPct(Math.round((i + 1) / total * 100))
      }
      flash(`Hochgeladen: ${file.name}`); loadFiles(); loadUploads()
    } catch {
      flash('Upload fehlgeschlagen')
    } finally {
      setUploading(false)
      ownSessionIdRef.current = ''
      // Force an immediate refresh so the just-finished session disappears
      // from broadcasts (server removes it on the final chunk but a 3s tick
      // would otherwise still see it briefly).
      setTimeout(loadUploads, 300)
    }
  }

  function handleUploadCopy() {
    if (!conflictFile) return
    const { file } = conflictFile
    const parts = file.name.split('.')
    const ext = parts.length > 1 ? '.' + parts.pop() : ''
    const base = parts.join('.')
    let n = 1
    let newName = `${base} (${n})${ext}`
    while (files.some(f => f.name === newName)) { n++; newName = `${base} (${n})${ext}` }
    const renamed = new File([file], newName, { type: file.type })
    setConflictFile(null)
    doUpload(renamed, false)
  }

  async function startStream(filename: string, seekSeconds = 0) {
    // Single endpoint: backend always kills any running ffmpeg, clears orphan
    // procs in the container, and resets resume state if switching videos.
    // Response includes { wasRunning, killedCount, clearedResume } so we can
    // give precise feedback about what happened on the server.
    const wasRunning = !!status?.running
    setSwitching(true)
    flash(wasRunning ? `Wechselt zu: ${filename}…` : `Gestartet: ${filename}…`)
    try {
      const res = await apiCall('/stream/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename, streamKey: 'live', seekSeconds }),
      })
      if (!res.ok) {
        console.error('[startStream] failed', { filename, seekSeconds, error: res.error, status: res.status, data: res.data })
        flashPersist(`Live fehlgeschlagen: ${res.error}`)
        return
      }
      const d = res.data || {}
      const killed = d.killedCount ?? 0
      if (wasRunning && d.switched) {
        const tail = killed > 0 ? ` (${killed} ffmpeg beendet)` : ''
        flash(`Gewechselt zu: ${filename}${tail}`)
      } else {
        flash(`Gestartet: ${filename}`)
      }
    } catch (e: any) {
      // Should not happen since apiCall swallows errors, but defend anyway
      const msg = e?.message || String(e)
      console.error('[startStream] uncaught exception', e)
      flashPersist(`Live fehlgeschlagen: ${msg}`)
    } finally {
      setSwitching(false)
      setSeekDraft(null)
      loadStatus()
    }
  }

  async function stopStream() {
    const res = await apiCall('/stream/stop', { method: 'POST' })
    if (res.ok) flash('Pausiert')
    else flashPersist(`Pause fehlgeschlagen: ${res.error}`)
    loadStatus()
  }

  async function fullStop() {
    const res = await apiCall('/stream/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ full: true }),
    })
    if (res.ok) flash('Stream beendet')
    else flashPersist(`Stopp fehlgeschlagen: ${res.error}`)
    loadStatus()
  }

  async function forceReset() {
    setResetting(true)
    flash('SRS zurücksetzen…')
    const res = await apiCall('/srs/force-reset', { method: 'POST' })
    if (!res.ok) {
      flashPersist(`Force-Reset fehlgeschlagen: ${res.error}`)
      setResetting(false)
      return
    }
    const d = res.data || {}
    const n = d.killed_count ?? (Array.isArray(d.killed) ? d.killed.length : 0)
    if (n > 0) flash(`${n} ffmpeg${n === 1 ? '' : 's'} gekillt — SRS-Slot wird in ~30s frei`)
    else if (d.slot_will_free) flash('SRS-Slot freigegeben ✓')
    else flash('Nichts zu killen')
    setResetting(false)
    loadStatus()
    if (showDiag) loadDiag()
  }

  async function assignSlot(slot: SlotDef, filename: string) {
    const t = getSlotTime(slot)
    const [hh, mm] = t.split(':').map(Number)
    const utcDate = berlinToUTC(slot.date, hh, mm)
    if (utcDate.getTime() < Date.now()) { flash('Slot liegt in der Vergangenheit — bitte andere Zeit wählen'); return }
    const r = await fetch(`${API}/stream/schedule`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename, streamKey: 'live', datetime: utcDate.toISOString() }),
    })
    const d = await r.json().catch(() => ({}))
    if (r.ok) {
      addHistory({ datetime: utcDate.toISOString(), filename, mode: 'video' })
      if (slot.slot === 3) markSundayLive(slot.date, 'set')
    }
    flash(r.ok ? `Eingeplant: ${filename} um ${t}` : (d.error || `Fehler ${r.status}`), r.ok ? false : true)
    setAssigning(null); loadStatus()
  }

  async function assignLiveSlot(slot: SlotDef) {
    const t = getSlotTime(slot)
    const [hh, mm] = t.split(':').map(Number)
    const utcDate = berlinToUTC(slot.date, hh, mm)
    if (utcDate.getTime() < Date.now()) { flash('Slot liegt in der Vergangenheit — bitte andere Zeit wählen'); return }
    const r = await fetch(`${API}/stream/schedule`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'live', streamKey: 'live', datetime: utcDate.toISOString() }),
    })
    const d = await r.json().catch(() => ({}))
    if (r.ok) {
      addHistory({ datetime: utcDate.toISOString(), mode: 'live' })
      if (slot.slot === 3) markSundayLive(slot.date, 'live')
    }
    flash(r.ok ? `🔴 Live-Slot gesetzt: ${t} (manuell via OBS starten)` : (d.error || `Fehler ${r.status}`), r.ok ? false : true)
    setAssigning(null); loadStatus()
  }

  // Loescht einen geplanten Slot beim Studio-API.
  async function deleteSlotJob(jobId: string, datetime: string) {
    await fetch(`${API}/stream/schedule/${jobId}`, { method: 'DELETE' })
    removeHistory(datetime)
    // Sonntags-Live-Slot selbst geloescht -> nicht automatisch wieder anlegen.
    const ms = new Date(datetime).getTime()
    if (Number.isFinite(ms)) {
      const dayKey = berlinDayKey(ms)
      const isSunday = new Date(dayKey + 'T12:00:00').getDay() === 0
      if (isSunday && ms >= berlinToUTC(dayKey, 18, 0).getTime()) markSundayLive(dayKey, 'off')
    }
    loadStatus()
  }

  // Klick auf "Loeschen": bei kommenden Slots erst nachfragen, weil sich
  // "Slot loeschen" und "Slot live schalten" beim Bediener leicht verwechseln.
  function askDeleteSlot(job: ScheduledJob) {
    const ms = new Date(job.datetime).getTime()
    // Slot laeuft schon oder liegt in der Vergangenheit -> direkt loeschen,
    // live schalten ist dann nicht mehr moeglich.
    if (!Number.isFinite(ms) || ms <= Date.now()) {
      deleteSlotJob(job.id, job.datetime)
      return
    }
    setSlotDeleteAsk({
      jobId: job.id,
      datetime: job.datetime,
      when: new Date(job.datetime).toLocaleString('de-DE', {
        timeZone: 'Europe/Berlin', weekday: 'short', day: '2-digit', month: '2-digit',
        hour: '2-digit', minute: '2-digit',
      }),
      isLive: job.mode === 'live',
    })
  }

  // Aus einem Video-Slot einen Live-Slot machen. Wichtig: erst den alten Job
  // loeschen - die Studio-API legt pro POST einen neuen Job an, sonst laeuft
  // der Video-Timer des alten Slots parallel und das Video startet statt OBS.
  async function switchSlotToLive(jobId: string, datetime: string) {
    await fetch(`${API}/stream/schedule/${jobId}`, { method: 'DELETE' })
    const r = await fetch(`${API}/stream/schedule`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'live', streamKey: 'live', datetime }),
    })
    const d = await r.json().catch(() => ({}))
    if (r.ok) {
      addHistory({ datetime, mode: 'live' })
      const ms = new Date(datetime).getTime()
      if (Number.isFinite(ms)) {
        const dayKey = berlinDayKey(ms)
        const isSunday = new Date(dayKey + 'T12:00:00').getDay() === 0
        if (isSunday && ms >= berlinToUTC(dayKey, 18, 0).getTime()) markSundayLive(dayKey, 'live')
      }
      flash('🔴 Live-Slot gesetzt - jetzt manuell via OBS starten')
    } else {
      flash(d.error || `Fehler ${r.status}`, true)
    }
    loadStatus()
  }

  const [deletingName, setDeletingName] = useState<string | null>(null)

  // 05:00-Routine ein-/ausschalten. Der Cron-Job liest dieselbe Flag-Datei.
  async function toggleDailyReplan(on: boolean) {
    setDailyReplanBusy(true)
    try {
      const res = await fetch('/api/studio/daily-replan', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: on }),
      })
      const d = await res.json().catch(() => ({}))
      if (res.ok) {
        setDailyReplan(on)
        flash(on ? '05:00-Routine: Videos werden taeglich neu belegt' : '05:00-Routine: repariert nur noch kaputte Slots')
      } else {
        flash(d.error || `Fehler ${res.status}`, true)
      }
    } catch {
      flash('Fehler beim Speichern der Option', true)
    }
    setDailyReplanBusy(false)
  }

  // Bestehende Video-Slots neu zufaellig belegen (gleiche Zeit, neue Videos).
  // Nur ab morgen - heutige Slots bleiben unangetastet.
  async function replanSlots() {
    if (files.length === 0) { flash('Keine Videos vorhanden'); return }
    const now = new Date()
    const todayBerlin = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' })
    const tomorrowBerlin = new Date(now.getTime() + 86400000)
      .toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' })

    const videoJobs = (status.scheduled || []).filter(j => {
      if ((j.mode || 'video') !== 'video') return false
      if (!j.filename) return false
      const d = new Date(j.datetime).toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' })
      return d >= tomorrowBerlin
    })
    if (videoJobs.length === 0) { flash('Keine Video-Slots ab morgen zum Umplanen'); return }
    if (!confirm(`${videoJobs.length} Slot(s) ab morgen neu belegen? Heutige Slots bleiben unverändert.`)) return

    setAutoFilling(true)
    const pool = [...files].sort((a, b) => b.mtime - a.mtime).slice(0, autoFillN)
    const HALB_LEBENSDAYS = 3
    const KEILE = 1.2
    const newestMtime = pool.length ? pool[0].mtime : 0
    const pickFile = () => {
      if (!autoFillWeighted) return pool[Math.floor(Math.random() * pool.length)]
      const weights = pool.map(f => {
        const ageDays = Math.max(0, (newestMtime - f.mtime) / 86400000)
        return Math.max((HALB_LEBENSDAYS / (ageDays + 1)) ** KEILE, 1e-6)
      })
      const total = weights.reduce((a, b) => a + b, 0)
      let r = Math.random() * total
      for (let i = 0; i < pool.length; i++) {
        r -= weights[i]
        if (r <= 0) return pool[i]
      }
      return pool[pool.length - 1]
    }

    let changed = 0
    for (const job of videoJobs) {
      const file = pickFile()
      await fetch(`${API}/stream/schedule/${job.id}`, { method: 'DELETE' })
      const r = await fetch(`${API}/stream/schedule`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, datetime: job.datetime, mode: 'video', streamKey: 'live' }),
      })
      if (r.ok) changed++
    }
    await loadStatus()
    flash(`${changed} Slot(s) neu belegt`)
    setAutoFilling(false)
  }

  async function autoFillSlots() {
    if (files.length === 0) { flash('Keine Videos vorhanden'); return }
    setAutoFilling(true)
    const recentFiles = [...files].sort((a, b) => b.mtime - a.mtime).slice(0, autoFillN)
    // Gewichtete Auswahl: je aelter ein Video, desto kleiner sein Gewicht.
    // Gewicht = (HALB_LEBENSDAYS / (Alter_Tage + 1)) ^ KEILE  -> neuere deutlich haeufiger,
    // aeltere bleiben mit kleinem Restgewicht waehlbar (nie 0).
    const HALB_LEBENSDAYS = 3
    const KEILE = 1.2
    const newestMtime = recentFiles.length ? recentFiles[0].mtime : 0
    const weightFor = (mtime: number) => {
      const ageDays = Math.max(0, (newestMtime - mtime) / 86400000)
      return Math.max((HALB_LEBENSDAYS / (ageDays + 1)) ** KEILE, 1e-6)
    }
    const pickFile = () => {
      if (!autoFillWeighted) return recentFiles[Math.floor(Math.random() * recentFiles.length)]
      const weights = recentFiles.map(f => weightFor(f.mtime))
      const total = weights.reduce((a, b) => a + b, 0)
      let r = Math.random() * total
      for (let i = 0; i < recentFiles.length; i++) {
        r -= weights[i]
        if (r <= 0) return recentFiles[i]
      }
      return recentFiles[recentFiles.length - 1]
    }
    const now = new Date()
    const todayBerlin = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' })
    const cutoff = new Date(now); cutoff.setDate(cutoff.getDate() + autoFillDays)
    const emptyFuture = slots.filter(s => {
      if (s.date === todayBerlin) return false
      if (s.slot === 3) return false
      if (berlinToUTC(s.date, 0, 0) >= cutoff) return false
      if (berlinToUTC(s.date, 23, 59) < now) return false
      return !matchJob(s, status.scheduled, baseSlotTime(s.date, s.slot))
    })
    if (emptyFuture.length === 0) { flash('Keine leeren Slots im gewählten Zeitraum'); setAutoFilling(false); return }
    let filled = 0
    for (const slot of emptyFuture) {
      const t = getSlotTime(slot)
      const [h, m] = t.split(':').map(Number)
      const when = berlinToUTC(slot.date, h, m)
      if (when <= now) continue
      const file = pickFile()
      const res = await apiCall('/stream/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, datetime: when.toISOString(), mode: 'video', streamKey: 'live' }),
      })
      if (res.ok) filled++
    }
    await loadStatus()
    flash(`${filled} Slot(s) automatisch gefüllt`)
    setAutoFilling(false)
  }
  async function deleteFile(name: string) {
    if (preview === name) setPreview(null)
    setDeletingName(name)
    try {
      const r = await fetch(`${API}/files/${encodeURIComponent(name)}`, { method: 'DELETE' })
      if (!r.ok) {
        const txt = await r.text().catch(() => r.statusText)
        alert(`Löschen fehlgeschlagen: HTTP ${r.status}\n${txt.slice(0, 200)}`)
      }
    } catch (e: any) {
      alert(`Löschen fehlgeschlagen: ${e?.message ?? 'Netzwerkfehler'}`)
    } finally {
      setDeletingName(null)
      loadFiles()
    }
  }

  async function confirmAndDelete() {
    if (!confirmDelete) return
    setConfirmDelete(null)
    await deleteFile(confirmDelete)
  }

  function openPreview(name: string) {
    const next = preview === name ? null : name
    setPreview(next)
    if (next !== null) setVideoKey(k => k + 1)
  }

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault(); setDrag(false)
    const f = e.dataTransfer.files[0]; if (f) doUpload(f)
  }

  // --- Shared styles ---
  const pad = isMobile ? 12 : 20
  const card: React.CSSProperties = {
    background: C.surface, border: `1px solid ${C.border}`, borderRadius: 8, padding: pad,
  }
  const label: React.CSSProperties = {
    fontSize: 10, fontWeight: 700, letterSpacing: 1.5, textTransform: 'uppercase' as const,
    color: C.faint, marginBottom: isMobile ? 10 : 14, display: 'block',
  }
  const btnPrimary = (danger?: boolean): React.CSSProperties => ({
    display: 'inline-flex', alignItems: 'center', gap: 5,
    padding: isMobile ? '9px 14px' : '7px 14px', borderRadius: 5, border: 'none', cursor: 'pointer', fontSize: isMobile ? 13 : 12,
    fontWeight: 600, letterSpacing: 0.3, minHeight: 36,
    background: danger ? C.redLight : C.goldDark,
    color: danger ? C.red : C.surface,
  })
  const btnSmall = (variant: 'gold' | 'danger' | 'ghost' = 'ghost'): React.CSSProperties => ({
    display: 'inline-flex', alignItems: 'center', gap: 4,
    padding: isMobile ? '8px 12px' : '4px 10px', borderRadius: 4, border: `1px solid ${variant === 'danger' ? C.red : variant === 'gold' ? C.goldDark : C.border}`,
    cursor: 'pointer', fontSize: isMobile ? 12 : 11, fontWeight: 600, minHeight: 32,
    background: variant === 'danger' ? C.redLight : variant === 'gold' ? C.gold : 'transparent',
    color: variant === 'danger' ? C.red : variant === 'gold' ? C.text : C.muted,
  })
  const inputStyle: React.CSSProperties = {
    background: C.bg, border: `1px solid ${C.border}`, color: C.text,
    borderRadius: 4, padding: isMobile ? '9px 10px' : '5px 8px', fontSize: isMobile ? 14 : 12, outline: 'none',
    minHeight: 36,
  }

  const groupedSlots: Record<string, SlotDef[]> = {}
  slots.forEach(sl => { if (!groupedSlots[sl.date]) groupedSlots[sl.date] = []; groupedSlots[sl.date].push(sl) })

  return (
    <div style={{ minHeight: '100vh', background: C.bg, color: C.text, fontFamily: '"DM Sans", system-ui, sans-serif', fontSize: 14 }}>

      {/* Header */}
      <header style={{ display: 'flex', alignItems: 'center', gap: 12, padding: isMobile ? '12px 14px' : '14px 28px', background: C.surface, borderBottom: `1px solid ${C.border}`, position: 'sticky', top: 0, zIndex: 20, flexWrap: 'wrap' as const }}>
        <span style={{ fontSize: 15, fontWeight: 700, letterSpacing: 0.3, color: C.text }}>Video Steuerung</span>
        {directApi && (
          <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.8, color: C.green, background: C.greenLight, border: `1px solid ${C.green}`, borderRadius: 3, padding: '2px 7px' }}>
            DIRECT
          </span>
        )}
        {statusError && (
          <span title="Verbindung zur API fehlgeschlagen. Letzte Aktionen könnten fehlgeschlagen sein — Details in der Browser-Konsole."
            style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.8, color: C.orange, background: '#FDF4EE', border: `1px solid ${C.orange}`, borderRadius: 3, padding: '2px 7px', cursor: 'help' }}>
            KEINE VERBINDUNG
          </span>
        )}
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 10 }}>
          <button onClick={() => setShowDiag(v => !v)}
            style={{ ...btnSmall(showDiag ? 'gold' : 'ghost'), fontSize: 10 }}>
            {showDiag ? 'Diagnose ▲' : 'Diagnose'}
          </button>
          <span style={{ width: 8, height: 8, borderRadius: '50%', background: status.running ? C.green : C.faint, display: 'inline-block' }} />
          <span style={{ fontSize: 11, fontWeight: 700, letterSpacing: 1.2, color: status.running ? C.green : C.faint }}>
            {status.running ? 'LIVE' : 'OFFLINE'}
          </span>
        </div>
      </header>

      {/* Flash */}
      {msg && (
        <div style={{ background: C.gold, color: C.text, padding: '9px 28px', fontSize: 12, fontWeight: 600, borderBottom: `1px solid ${C.goldDark}` }}>
          {msg}
        </div>
      )}

      {/* Conflict dialog */}
      {conflictFile && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(44,36,22,.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
          <div style={{ ...card, maxWidth: 380, width: 'calc(100% - 32px)', boxShadow: '0 12px 32px rgba(44,36,22,.15)' }}>
            <span style={label}>Datei existiert</span>
            <p style={{ color: C.muted, marginBottom: 20, fontSize: 13 }}>„{conflictFile.name}" ist bereits vorhanden. Überschreiben oder Kopie erstellen?</p>
            <div style={{ display: 'flex', gap: 8 }}>
              <button style={btnPrimary(true)} onClick={() => { const f = conflictFile; setConflictFile(null); doUpload(f.file, true) }}>Überschreiben</button>
              <button style={btnPrimary()} onClick={handleUploadCopy}>Kopie</button>
              <button style={btnSmall('ghost')} onClick={() => setConflictFile(null)}>Abbrechen</button>
            </div>
          </div>
        </div>
      )}

      {/* Delete confirmation */}
      {confirmDelete && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(44,36,22,.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
          <div style={{ ...card, maxWidth: 380, width: 'calc(100% - 32px)', boxShadow: '0 12px 32px rgba(44,36,22,.15)' }}>
            <span style={label}>Datei löschen?</span>
            <p style={{ color: C.muted, marginBottom: 20, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>„{confirmDelete}"</p>
            <div style={{ display: 'flex', gap: 8 }}>
              <button style={btnPrimary(true)} onClick={confirmAndDelete}>Ja, löschen</button>
              <button style={btnSmall('ghost')} onClick={() => setConfirmDelete(null)}>Abbrechen</button>
            </div>
          </div>
        </div>
      )}

      {/* Slot loeschen? Frage: wirklich loeschen oder live schalten? */}
      {slotDeleteAsk && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(44,36,22,.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
          <div style={{ ...card, maxWidth: 420, width: 'calc(100% - 32px)', boxShadow: '0 12px 32px rgba(44,36,22,.15)' }}>
            <span style={label}>Slot {slotDeleteAsk.when}</span>
            <p style={{ color: C.text, fontSize: 13, marginBottom: 6, fontWeight: 600 }}>Wirklich löschen — oder soll der Slot live gehen?</p>
            <p style={{ color: C.muted, fontSize: 12, marginBottom: 20 }}>
              {slotDeleteAsk.isLive
                ? 'Der Slot ist bereits als Live eingetragen (🔴). Beobachte ihn beim Starten und entscheide dann.'
                : 'Wenn du heute selbst streamen willst, wähle „Live schalten“ — der Slot startet dann als Live-Stream über OBS statt mit einem Video.'}
            </p>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button style={btnPrimary(true)} onClick={async () => {
                const ask = slotDeleteAsk
                setSlotDeleteAsk(null)
                await deleteSlotJob(ask.jobId, ask.datetime)
              }}>Ja, löschen</button>
              {!slotDeleteAsk.isLive && (
                <button style={{ ...btnSmall('danger'), fontWeight: 700 }} onClick={async () => {
                  const ask = slotDeleteAsk
                  setSlotDeleteAsk(null)
                  await switchSlotToLive(ask.jobId, ask.datetime)
                }}>🔴 Live schalten</button>
              )}
              <button style={btnSmall('ghost')} onClick={() => setSlotDeleteAsk(null)}>Abbrechen</button>
            </div>
          </div>
        </div>
      )}

      {/* Assign modal */}
      {assigning && (
        <div style={{ position: 'fixed', inset: 0, background: 'rgba(44,36,22,.4)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 100 }}>
          <div style={{ ...card, maxWidth: 420, width: 'calc(100% - 32px)', maxHeight: '80vh', overflow: 'auto', boxShadow: '0 12px 32px rgba(44,36,22,.15)' }}>
            <span style={label}>Slot zuweisen</span>
            <p style={{ color: C.muted, fontSize: 12, marginBottom: 12 }}>{assigning.label} · Slot {assigning.slot} · {getSlotTime(assigning)}</p>
            <div onClick={() => assignLiveSlot(assigning)}
              style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 12px', borderRadius: 5, border: `1px solid ${C.red}`, marginBottom: 12, cursor: 'pointer', background: C.redLight }}
              onMouseEnter={e => (e.currentTarget.style.background = '#F5E0E0')}
              onMouseLeave={e => (e.currentTarget.style.background = C.redLight)}>
              <span style={{ fontSize: 16, lineHeight: 1 }}>🔴</span>
              <span style={{ flex: 1, fontWeight: 700, fontSize: 13, color: C.red }}>I stream live</span>
              <span style={{ fontSize: 10, color: C.muted }}>{assigning.slot === 3 ? 'Standard für diesen Slot' : 'kein Auto-Start'}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
              <div style={{ flex: 1, height: 1, background: C.border }} />
              <span style={{ fontSize: 10, color: C.faint, letterSpacing: 1, textTransform: 'uppercase' }}>oder Video</span>
              <div style={{ flex: 1, height: 1, background: C.border }} />
            </div>
            {files.length === 0 && <div style={{ color: C.faint }}>Keine Dateien vorhanden</div>}
            {files.map((f, i) => (
              <div key={f.name} onClick={() => assignSlot(assigning, f.name)}
                style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px', borderRadius: 5, border: `1px solid ${C.border}`, marginBottom: 6, cursor: 'pointer', background: C.bg }}
                onMouseEnter={e => (e.currentTarget.style.background = '#F5EDD8')}
                onMouseLeave={e => (e.currentTarget.style.background = C.bg)}>
                <span style={{ fontSize: 10, fontWeight: 700, color: C.faint, minWidth: 20 }}>#{stableNumber.get(f.name) ?? (i+1)}</span>
                <ThumbnailImg name={f.name} size={40} />
                <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13 }}>{f.name}</span>
                {f.duration ? <span style={{ color: C.faint, fontSize: 11 }}>{fmtDuration(f.duration)}</span> : null}
              </div>
            ))}
            <button style={{ ...btnSmall('ghost'), marginTop: 12 }} onClick={() => setAssigning(null)}>Abbrechen</button>
          </div>
        </div>
      )}

      <div style={{ maxWidth: 1400, margin: '0 auto', padding: isMobile ? '12px' : '18px 20px 0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <BerlinClock />
        <div style={{ fontSize: 11, color: C.faint }}>
          Slot-Zeiten: 06:30 (Mo-Fr) · 07:00 (Sa/So) · 10:00 · So 20:30 — alle Zeiten Europe/Berlin
        </div>
      </div>
      <div style={{ maxWidth: 1400, margin: '0 auto', padding: isMobile ? '12px' : '20px', display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '360px 1fr', gap: isMobile ? 12 : 20 }}>

        {otherUploads.length > 0 && !uploading && (
          <div style={{ gridColumn: '1 / -1' }}>
            <UploadBanner uploads={otherUploads} />
          </div>
        )}

        {/* Left column */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: isMobile ? 10 : 16 }}>

          {/* Now streaming / resume panel */}
          {(status.running || (status.resumeAt && status.resumeAt > 0)) && (() => {
            const filename = status.running ? status.info?.filename : status.lastInfo?.filename
            const dur = files.find(f => f.name === filename)?.duration ?? 0
            const posSecs = seekDraft ?? status.progressSecs ?? 0
            const pct = dur > 0 ? Math.min(100, (posSecs / dur) * 100) : 0
            const remaining = dur > 0 ? fmtDuration(Math.max(0, dur - posSecs)) : ''
            return (
              <div style={{ ...card, borderColor: status.running ? C.green : C.border, borderLeftWidth: 3, borderLeftColor: status.running ? C.green : C.faint }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
                  <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1.5, textTransform: 'uppercase' as const, color: C.faint }}>
                    {status.running ? 'Jetzt live' : 'Pausiert'}
                  </span>
                  {status.running && status.info?.started && (() => {
                    const t = new Date(status.info.started).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' })
                    return <span style={{ fontSize: 10, color: C.faint }}>· gestartet {t}</span>
                  })()}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 12 }}>
                  {filename && <ThumbnailImg name={filename} size={40} />}
                  <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13 }}>{filename}</span>
                </div>
                {dur > 0 && (
                  <>
                    <div style={{ height: 3, background: C.border, borderRadius: 2, overflow: 'hidden', marginBottom: 6 }}>
                      <div style={{ height: '100%', background: status.running ? C.green : C.faint, width: `${pct}%`, transition: seekDraft !== null ? 'none' : 'width 1s linear' }} />
                    </div>
                    <input type="range" min={0} max={Math.round(dur)} value={Math.round(posSecs)} disabled={switching}
                      onInput={e => setSeekDraft(parseInt((e.target as HTMLInputElement).value))}
                      onMouseUp={e => { if (switching) return; const s = parseInt((e.target as HTMLInputElement).value); startStream(filename!, s) }}
                      onTouchEnd={e => { if (switching) return; const s = parseInt((e.target as HTMLInputElement).value); startStream(filename!, s) }}
                      style={{ width: '100%', marginBottom: 6, accentColor: C.goldDark }} />
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: C.faint, marginBottom: 14 }}>
                      <span>{fmtDuration(posSecs)}</span>
                      <span>{remaining ? `−${remaining}` : fmtDuration(dur)}</span>
                    </div>
                  </>
                )}
                {!dur && status.running && <div style={{ color: C.faint, fontSize: 12, marginBottom: 14 }}>Position: {status.progress || '—'}</div>}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' as const }}>
                  {status.running ? (
                    <>
                      <button style={btnPrimary()} onClick={stopStream} disabled={switching}>Pause</button>
                      <button style={btnPrimary(true)} onClick={fullStop} disabled={switching}>Stopp</button>
                      <button style={btnSmall()} onClick={() => startStream(filename!, 0)} disabled={switching}>Von Anfang</button>
                    </>
                  ) : (
                    <>
                      <button style={btnPrimary()} onClick={() => startStream(filename!, status.resumeAt ?? 0)} disabled={switching}>Fortsetzen {fmtDuration(status.resumeAt ?? 0)}</button>
                      <button style={btnSmall('danger')} onClick={fullStop}>Verwerfen</button>
                    </>
                  )}
                </div>
              </div>
            )
          })()}

          {/* Upload */}
          <div style={card}>
            <span style={label}>Upload</span>
            <div
              onClick={() => fileInputRef.current?.click()}
              onDragOver={e => { e.preventDefault(); setDrag(true) }}
              onDragLeave={() => setDrag(false)} onDrop={onDrop}
              style={{ border: `2px dashed ${drag ? C.goldDark : C.border}`, borderRadius: 6, padding: '18px 16px', textAlign: 'center' as const, cursor: 'pointer', background: drag ? '#F5EDD8' : 'transparent', marginBottom: uploading ? 10 : 0 }}>
              <p style={{ color: C.muted, fontSize: 13, margin: 0 }}>
                <span style={{ color: C.goldDark, fontWeight: 600 }}>Datei wählen</span> oder hierher ziehen
              </p>
              <input ref={fileInputRef} type="file" accept="video/*" style={{ display: 'none' }}
                onChange={e => { const f = e.target.files?.[0]; if (f) doUpload(f); e.target.value = '' }} />
            </div>
            {uploading && (
              <div style={{ marginTop: 10 }}>
                <div style={{ height: 3, background: C.border, borderRadius: 2, overflow: 'hidden' }}>
                  <div style={{ height: '100%', background: C.goldDark, width: `${uploadPct}%`, transition: 'width .3s' }} />
                </div>
                <span style={{ fontSize: 11, color: C.muted, marginTop: 4, display: 'block' }}>{uploadPct}% hochgeladen</span>
              </div>
            )}
            <p style={{ fontSize: 11, color: C.muted, marginTop: 12, textAlign: 'center' as const, marginBottom: 0 }}>
              Für Upload aus Google Drive: nach unten scrollen
            </p>
          </div>

          {/* Preview player */}
          {preview && (
            <div style={card}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <span style={label}>Vorschau</span>
                <button onClick={() => setPreview(null)} style={{ background: 'none', border: 'none', color: C.faint, cursor: 'pointer', fontSize: 16, lineHeight: 1 }}>×</button>
              </div>
              <div style={{ fontSize: 11, color: C.faint, marginBottom: 8, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{preview}</div>
              <video key={videoKey} controls preload="metadata" style={{ width: '100%', borderRadius: 5, background: '#1a1509', display: 'block' }}
                src={`${API}/files/${encodeURIComponent(preview)}/stream?v=${videoKey}`} />
              {!status.running && (
                <button style={{ ...btnPrimary(), width: '100%', marginTop: 10, justifyContent: 'center' }} onClick={() => startStream(preview)}>
                  Jetzt streamen
                </button>
              )}
            </div>
          )}

          {/* Video library */}
          <div style={card}>
            <span style={label}>Mediathek ({files.length})</span>
            {files.length === 0 && <div style={{ color: C.faint, fontSize: 13 }}>Noch keine Dateien hochgeladen</div>}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {files.map((f, idx) => (
                <div key={f.name} style={{ borderRadius: 6, border: `1px solid ${C.border}`, overflow: 'hidden', background: C.bg }}>
                  <div style={{ position: 'relative', width: '100%', paddingBottom: '40%', background: '#1a1509', overflow: 'hidden' }}>
                    <img src={`${API}/files/${encodeURIComponent(f.name)}/thumbnail`}
                      alt="" loading="lazy"
                      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }}
                      onError={e => { (e.target as HTMLImageElement).style.display = 'none' }} />
                    <button onClick={() => openPreview(f.name)}
                      style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', background: preview === f.name ? 'rgba(211,188,118,.25)' : 'rgba(44,36,22,.25)', border: 'none', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                      <div style={{ width: 36, height: 36, borderRadius: '50%', background: 'rgba(253,251,248,.85)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <svg width="14" height="14" viewBox="0 0 24 24" fill={C.text}><polygon points="5,3 19,12 5,21" /></svg>
                      </div>
                    </button>
                    <span title="Nummer und Aufnahmezeit (Europe/Berlin)" style={{ position: 'absolute', top: 6, left: 8, background: 'rgba(44,36,22,.75)', color: '#FAF7F2', fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 3, whiteSpace: 'nowrap' }}>#{stableNumber.get(f.name) ?? (idx + 1)} · {recTime(f)}</span>
                  </div>
                  <div style={{ padding: '7px 10px', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>{f.name}</span>
                    {(() => {
                      // Kein YouTube-Upload aus der Mediathek (Viktor 2026-12-04).
                      // Der Link auf eine bereits hochgeladene Version bleibt.
                      const liveVidId = f.yt_video_id
                      const isYtDeleted = !!liveVidId && ytDeleted[liveVidId] === true
                      if (f.yt_uploaded && !isYtDeleted && liveVidId) {
                        return (
                          <a href={f.yt_url ?? `https://youtu.be/${liveVidId}`} target="_blank" rel="noreferrer"
                            title={`Auf YouTube: ${f.yt_url ?? ''}`}
                            style={{ flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 4, textDecoration: 'none' }}>
                            <YouTubeIcon size={16} lit={true} />
                          </a>
                        )
                      }
                      return null
                    })()}
                    {f.duration ? <span style={{ color: C.faint, fontSize: 11, flexShrink: 0 }}>{fmtDuration(f.duration)}</span> : null}
                    <span style={{ color: C.faint, fontSize: 11, flexShrink: 0 }}>{fmt(f.size)}</span>
                    <button onClick={() => startStream(f.name)} disabled={switching}
                      style={btnSmall(status.running && status.info?.filename === f.name ? 'ghost' : 'gold')}
                      title={status.running ? 'Anderen Stream starten (aktueller wird gestoppt)' : 'Jetzt streamen'}>
                      {status.running && status.info?.filename === f.name ? '▶ Live' : 'Live'}
                    </button>
                    <button onClick={() => setConfirmDelete(f.name)} disabled={deletingName === f.name}
                      title="Aus Mediathek löschen"
                      style={{ background: 'none', border: '1px solid rgba(163,80,80,.3)', color: '#A35050', cursor: deletingName === f.name ? 'wait' : 'pointer', fontSize: 14, fontWeight: 700, padding: '2px 7px', borderRadius: 3, lineHeight: 1 }}>
                      {deletingName === f.name ? '…' : '×'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Right column */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: isMobile ? 10 : 16 }}>

          {/* Live monitor — shows whenever SRS has an active publisher (OBS or file stream) */}
          {(status.running || srsLive) && (
            <div style={{ ...card, borderTop: `3px solid ${C.green}` }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <span style={label}>Live-Monitor</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button onClick={() => setLiveKey(Date.now())} style={btnSmall('ghost')} title="Player neu laden">↻</button>
                  {liveViewers > 0 && (
                    <span style={{ fontSize: 10, fontWeight: 700, color: C.muted, background: C.border, borderRadius: 10, padding: '1px 7px' }}>
                      👁 {liveViewers}
                    </span>
                  )}
                  <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: 1.2, color: C.green }}>● LIVE</span>
                </div>
              </div>
              <div style={{ fontSize: 11, color: C.muted, marginBottom: 8 }}>
                {status.running
                  ? `${status.info?.filename ?? ''}${status.progress ? ' · ' + status.progress : ''}`
                  : 'OBS-Stream aktiv'}
              </div>
              <LiveMonitorIframe liveKey={liveKey} />
            </div>
          )}

          {/* Schedule table */}
          <div style={card}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 }}>
              <span style={{ ...label, marginBottom: 0 }}>Zeitplan — nächste 14 Tage</span>
              {pastHistory.length > 0 && (
                <button onClick={() => setShowHistory(v => !v)} style={btnSmall('ghost')}>
                  {showHistory ? 'Verlauf ▲' : `Verlauf (${pastHistory.length}) ▼`}
                </button>
              )}
            </div>
            {/* Auto-fill toolbar */}
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap' as const, gap: 8, marginBottom: 14, padding: '8px 10px', background: C.bg, border: `1px solid ${C.border}`, borderRadius: 6 }}>
              <span style={{ fontSize: 11, fontWeight: 600, color: C.muted, whiteSpace: 'nowrap' as const }}>Zufällig füllen:</span>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: C.muted }}>
                Letzte Videos
                <input type="number" value={autoFillN} min={1} max={files.length || 1}
                  onChange={e => setAutoFillN(Math.max(1, parseInt(e.target.value) || 1))}
                  style={{ ...inputStyle, width: 50, textAlign: 'center' as const, padding: '3px 6px', minHeight: 28 }} />
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: C.muted }}>
                Tage voraus
                <input type="number" value={autoFillDays} min={1} max={14}
                  onChange={e => setAutoFillDays(Math.max(1, Math.min(14, parseInt(e.target.value) || 7)))}
                  style={{ ...inputStyle, width: 50, textAlign: 'center' as const, padding: '3px 6px', minHeight: 28 }} />
              </label>
              <button onClick={autoFillSlots} disabled={autoFilling || files.length === 0}
                style={{ ...btnSmall('gold'), marginLeft: 2, opacity: (autoFilling || files.length === 0) ? 0.5 : 1, cursor: (autoFilling || files.length === 0) ? 'not-allowed' : 'pointer' }}>
                {autoFilling ? '…' : 'Leere Slots füllen'}
              </button>
              <label
                title="Gewichtet: neuere Videos deutlich häufiger auswählen, ältere bleiben möglich. Ohne Häkchen: alle Videos gleich wahrscheinlich."
                style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: C.muted, cursor: 'pointer', marginLeft: 4 }}>
                <input type="checkbox" checked={autoFillWeighted}
                  onChange={e => setAutoFillWeighted(e.target.checked)}
                  style={{ width: 14, height: 14, margin: 0, cursor: 'pointer' }} />
                Gewichtet
              </label>
              <button onClick={replanSlots} disabled={autoFilling || files.length === 0}
                title="Bestehende Video-Slots ab morgen neu zufaellig belegen (heutige bleiben unveraendert)"
                style={{ ...btnSmall('ghost'), marginLeft: 2, opacity: (autoFilling || files.length === 0) ? 0.5 : 1, cursor: (autoFilling || files.length === 0) ? 'not-allowed' : 'pointer' }}>
                {autoFilling ? '…' : 'Slots neu belegen'}
              </button>
              <label
                title="05:00-Routine: AN = die Videos der Slots werden taeglich neu ausgewuerfelt. AUS = der Job repariert nur kaputte Slots, vorhandene Videos bleiben stehen."
                style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 11, color: C.muted, cursor: dailyReplanBusy ? 'wait' : 'pointer', marginLeft: 4 }}>
                <input type="checkbox" checked={dailyReplan} disabled={dailyReplanBusy}
                  onChange={e => toggleDailyReplan(e.target.checked)}
                  style={{ width: 14, height: 14, margin: 0, cursor: dailyReplanBusy ? 'wait' : 'pointer' }} />
                05:00 täglich neu belegen
              </label>
            </div>

            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                <thead>
                  <tr style={{ borderBottom: `2px solid ${C.border}` }}>
                    <th style={{ textAlign: 'left', padding: '6px 12px', color: C.faint, fontWeight: 600, fontSize: 10, letterSpacing: 0.8, textTransform: 'uppercase' as const, width: 110 }}>Datum</th>
                    <th style={{ textAlign: 'left', padding: '6px 12px', color: C.faint, fontWeight: 600, fontSize: 10, letterSpacing: 0.8, textTransform: 'uppercase' as const }}>Slot 1</th>
                    <th style={{ textAlign: 'left', padding: '6px 12px', color: C.faint, fontWeight: 600, fontSize: 10, letterSpacing: 0.8, textTransform: 'uppercase' as const }}>Slot 2</th>
                    <th style={{ textAlign: 'left', padding: '6px 12px', color: C.faint, fontWeight: 600, fontSize: 10, letterSpacing: 0.8, textTransform: 'uppercase' as const }}>Slot 3 (So 20:30)</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(groupedSlots).map(([date, daySlots], rowIdx) => {
                    const slot1 = daySlots.find(s => s.slot === 1)!
                    const slot2 = daySlots.find(s => s.slot === 2)!
                    const slot3 = daySlots.find(s => s.slot === 3)
                    // Der Job im Sonntags-Slot 3 gehoert in Spalte 3 und nicht
                    // in die Spalten 1+2 (Index-Matching der uebrigen Slots).
                    const slot3Job = slot3 ? matchJob(slot3, status.scheduled, baseSlotTime(slot3.date, 3)) : undefined
                    const jobs12 = slot3Job ? status.scheduled.filter(j => j.id !== slot3Job.id) : status.scheduled
                    // Heute zuerst nach Uhrzeit zuordnen: die Studio-API liefert bereits
                    // gelaufene Jobs nicht mehr zurueck. Bei rein positioneller Zuordnung
                    // rueckte dadurch der 10:00-Slot in Spalte 1 und Spalte 2 sah leer aus
                    // (Vorschlag 'jetzt+3h'). Jobs ohne passende Slot-Zeit (Ad-hoc) landen
                    // danach positionell auf den freien Spalten.
                    const todayBerlinDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' })
                    const isTodayRow = slot1.date === todayBerlinDate
                    const todayJobBySlot = new Map<number, ScheduledJob | undefined>()
                    if (isTodayRow) {
                      const used = new Set<string>()
                      for (const s of [slot1, slot2]) {
                        if (!s) continue
                        const near = matchJob(s, jobs12, baseSlotTime(s.date, s.slot))
                        if (near && !used.has(near.id)) { todayJobBySlot.set(s.slot, near); used.add(near.id) }
                      }
                      const rest = dayJobsFor(slot1, jobs12).filter(j => !used.has(j.id))
                      for (const s of [slot1, slot2]) {
                        if (!s || todayJobBySlot.has(s.slot)) continue
                        const next = rest.find(j => !used.has(j.id))
                        if (next) { todayJobBySlot.set(s.slot, next); used.add(next.id) }
                      }
                    }
                    return (
                      <tr key={date} style={{ borderBottom: `1px solid ${C.border}`, background: rowIdx % 2 === 0 ? 'transparent' : 'rgba(221,213,200,.15)' }}>
                        <td style={{ padding: '10px 12px', color: C.muted, whiteSpace: 'nowrap', fontSize: 12, fontWeight: 500 }}>{slot1.label}</td>
                        {[slot1, slot2, slot3].map((slot, slotIdx) => {
                          if (!slot) return null
                          const t = getSlotTime(slot)
                          const baseT = baseSlotTime(slot.date, slot.slot)
                          const todayBerlinDate = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Berlin' })
                          const isToday = isTodayRow
                          // Today: positional (ad-hoc jobs can be at any time).
                          // Future: proximity to base slot time (prevents cross-slot assignment).
                          const job = slot.slot === 3 ? slot3Job : (
                            isToday
                              ? todayJobBySlot.get(slot.slot)
                              : matchJob(slot, jobs12, baseT)
                          )
                          // Vergangenheit richtet sich nach der regulaeren Slot-Zeit (06:30/07:00,
                          // 10:00, 20:30). Sonst wuerde ein heute bereits gelaufener Slot nachmittags
                          // als leerer Slot mit Vorschlag jetzt+3h dastehen (sieht aus wie ein
                          // falscher Zeitplan).
                          const [bhh, bmm] = baseSlotTime(slot.date, slot.slot).split(':').map(Number)
                          const baseDt = berlinToUTC(slot.date, bhh, bmm)
                          // Heute bleibt planbar (ad-hoc: jetzt+1 Min bzw. jetzt+3 h); fuer
                          // kommende Tage zaehlt die regulaere Slot-Zeit (06:30/07:00, 10:00, So 20:30).
                          const isPast = !isToday && baseDt.getTime() < Date.now()
                          return (
                            // Ohne Sonntags-Slot 3 spaltet Slot 2 die Spalte mit,
                            // damit die Zeile wie vorher aussieht.
                            <td key={slot.slot} colSpan={slotIdx === 1 && !slot3 ? 2 : 1} style={{ padding: '8px 12px' }}>
                              {job ? (
                                job.mode === 'live' ? (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', background: C.redLight, border: `1px solid ${C.red}`, borderRadius: 5 }}>
                                    <span style={{ fontSize: 16, lineHeight: 1 }}>🔴</span>
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                      <div style={{ fontSize: 11, fontWeight: 700, color: C.red }}>{formatJobTime(job.datetime)}</div>
                                      <div style={{ fontSize: 11, color: C.red, fontWeight: 600 }}>Live — manuell via OBS starten</div>
                                    </div>
                                    <button onClick={() => askDeleteSlot(job)} style={btnSmall('danger')} title="Loeschen oder live schalten">×</button>
                                  </div>
                                ) : (
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                    <div style={{ position: 'relative', flexShrink: 0 }}>
                                      <ThumbnailImg name={job.filename ?? ''} size={36} />
                                      {job.filename && stableNumber.get(job.filename) && (
                                        <span style={{ position: 'absolute', top: 2, left: 2, background: 'rgba(44,36,22,.8)', color: '#FAF7F2', fontSize: 9, fontWeight: 700, padding: '1px 4px', borderRadius: 2, lineHeight: 1.4 }}>
                                          #{stableNumber.get(job.filename)}
                                        </span>
                                      )}
                                    </div>
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                      <div style={{ fontSize: 11, fontWeight: 700, color: C.green }}>{formatJobTime(job.datetime)}</div>
                                      <div style={{ fontSize: 11, color: C.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 160 }}>{job.filename}</div>
                                    </div>
                                    <button onClick={() => askDeleteSlot(job)} style={btnSmall('danger')} title="Loeschen oder live schalten">×</button>
                                  </div>
                                )
                              ) : isPast ? (
                                <span style={{ color: C.faint, fontSize: 11 }}>—</span>
                              ) : (
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                  <input type="time" value={t}
                                    onChange={e => setSlotTimes(prev => ({ ...prev, [slotKey(slot)]: e.target.value }))}
                                    style={inputStyle} />
                                    {isToday && t !== baseSlotTime(slot.date, slot.slot) && (
                                      <span style={{ fontSize: 10, color: C.faint }}
                                        title="Vorschlag fuer heute: ad-hoc, damit die Zeit noch in der Zukunft liegt.">
                                        {'jetzt + 1 Min'}
                                      </span>
                                    )}
                                  {slot.slot === 3 ? (
                                    <>
                                      <button onClick={() => assignLiveSlot(slot)} style={{ ...btnSmall('danger'), fontWeight: 700 }}
                                        title="Live-Slot (Standard) — Video aus der Mediathek wählbar">🔴 Live</button>
                                      <button onClick={() => setAssigning(slot)} style={btnSmall('gold')}>+ Video</button>
                                    </>
                                  ) : (
                                    <button onClick={() => setAssigning(slot)} style={btnSmall('gold')}>+ Zuweisen</button>
                                  )}
                                </div>
                              )}
                            </td>
                          )
                        })}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              {showHistory && pastHistory.length > 0 && (
                <div style={{ marginTop: 16, paddingTop: 12, borderTop: `1px dashed ${C.border}` }}>
                  <div style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.8, color: C.faint, textTransform: 'uppercase' as const, marginBottom: 8, paddingLeft: 12 }}>Verlauf</div>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                    <thead>
                      <tr style={{ borderBottom: `1px solid ${C.border}` }}>
                        <th style={{ textAlign: 'left', padding: '4px 12px', fontSize: 9, fontWeight: 700, color: C.faint, letterSpacing: 0.6, textTransform: 'uppercase' as const }}>Datum</th>
                        <th style={{ textAlign: 'left', padding: '4px 12px', fontSize: 9, fontWeight: 700, color: C.faint, letterSpacing: 0.6, textTransform: 'uppercase' as const }}>Video</th>
                        <th style={{ textAlign: 'right', padding: '4px 12px', fontSize: 9, fontWeight: 700, color: C.faint, letterSpacing: 0.6, textTransform: 'uppercase' as const }}>Zuschauer</th>
                        <th style={{ textAlign: 'right', padding: '4px 12px', fontSize: 9, fontWeight: 700, color: C.faint, letterSpacing: 0.6, textTransform: 'uppercase' as const }}>Ø Watchtime</th>
                        <th style={{ textAlign: 'right', padding: '4px 12px', fontSize: 9, fontWeight: 700, color: C.faint, letterSpacing: 0.6, textTransform: 'uppercase' as const }}>Dauer</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pastHistory.map(h => {
                        const hTime = new Date(h.datetime).getTime()
                        const stat = streamStats.find(s => Math.abs(s.startedAt - hTime) < 2 * 3600 * 1000)
                        return (
                          <tr key={h.datetime} style={{ borderBottom: `1px solid ${C.border}` }}>
                            <td style={{ padding: '7px 12px', color: C.muted, whiteSpace: 'nowrap', fontSize: 11 }}>
                              <div>{new Date(h.datetime).toLocaleDateString('de-DE', { timeZone: 'Europe/Berlin', weekday: 'short', day: 'numeric', month: 'short' })}</div>
                              <div style={{ color: C.faint, fontSize: 10 }}>{new Date(h.datetime).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' })} Uhr</div>
                            </td>
                            <td style={{ padding: '7px 12px' }}>
                              {h.mode === 'live' ? (
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <span style={{ fontSize: 14 }}>🔴</span>
                                  <span style={{ fontSize: 11, color: C.red, fontWeight: 600 }}>Live (OBS)</span>
                                </div>
                              ) : h.filename ? (
                                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                  <ThumbnailImg name={h.filename} size={28} />
                                  <span style={{ fontSize: 11, color: C.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 160 }}>{h.filename}</span>
                                </div>
                              ) : <span style={{ color: C.faint }}>—</span>}
                            </td>
                            <td style={{ padding: '7px 12px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                              {stat ? <span style={{ fontSize: 11, fontWeight: 700, color: C.text }}>👁 {stat.viewerCount}{stat.peakConcurrent > stat.viewerCount ? ` (max ${stat.peakConcurrent})` : ''}</span> : <span style={{ color: C.faint, fontSize: 11 }}>—</span>}
                            </td>
                            <td style={{ padding: '7px 12px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                              {stat ? <span style={{ fontSize: 11, color: C.muted }}>{fmtDuration(stat.avgViewSeconds)}</span> : <span style={{ color: C.faint, fontSize: 11 }}>—</span>}
                            </td>
                            <td style={{ padding: '7px 12px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                              {stat ? <span style={{ fontSize: 11, color: C.faint }}>{fmtDuration(stat.durationSeconds)}</span> : <span style={{ color: C.faint, fontSize: 11 }}>—</span>}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>

          {/* Diagnostic panel */}
          {showDiag && (
            <div style={{ ...card, borderColor: C.orange }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
                <span style={{ ...label, marginBottom: 0 }}>Diagnose &amp; Reset</span>
                <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
                  <button onClick={loadDiag} style={btnSmall('ghost')} title="Aktualisieren">↻</button>
                  <button onClick={forceReset} disabled={resetting}
                    style={{ ...btnPrimary(true), opacity: resetting ? 0.6 : 1 }}>
                    {resetting ? 'Warte…' : 'SRS Force-Reset'}
                  </button>
                </div>
              </div>

              {/* SRS active streams */}
              <span style={{ ...label, marginBottom: 8 }}>SRS Streams</span>
              {srsStreams.length === 0
                ? <div style={{ fontSize: 12, color: C.faint, marginBottom: 12 }}>Keine Streams / SRS nicht erreichbar</div>
                : srsStreams.map((s, i) => {
                    const w = s.video?.width, h = s.video?.height
                    const inKbps = s.kbps?.recv_30s ?? 0
                    const outKbps = s.kbps?.send_30s ?? 0
                    return (
                      <div key={i} style={{ fontSize: 12, fontFamily: 'monospace', padding: '6px 8px', background: C.bg, borderRadius: 4, marginBottom: 4, color: s.publish?.active ? C.green : C.muted }}>
                        <div>{s.app}/{s.name} — publisher: {s.publish?.active ? 'AKTIV' : 'inaktiv'} — clients: {s.clients ?? 0}</div>
                        {(w && h) ? <div style={{ color: C.faint, fontSize: 11 }}>  {w}×{h} • {inKbps}↓ kbps / {outKbps}↑ kbps</div> : null}
                      </div>
                    )
                  })
              }

              {/* Connected clients (IPs) */}
              <span style={{ ...label, marginBottom: 8, marginTop: 12 }}>Clients ({srsClients.length})</span>
              {srsClients.length === 0
                ? <div style={{ fontSize: 12, color: C.faint, marginBottom: 12 }}>Keine Zuschauer verbunden</div>
                : (
                  <div style={{ background: C.bg, borderRadius: 4, marginBottom: 12, overflow: 'hidden' }}>
                    {srsClients.map((cl, i) => {
                      const isPub = (cl.type || '').includes('publish')
                      const kindColor = isPub ? C.orange : C.green
                      const kindLabel = isPub ? 'PUBLISH' : (cl.type || '?').toUpperCase()
                      const sec = Math.round(cl.alive ?? 0)
                      return (
                        <div key={cl.id || i} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px', borderBottom: i < srsClients.length - 1 ? `1px solid ${C.border}` : 'none', fontSize: 12, fontFamily: 'monospace' }}>
                          <span style={{ minWidth: 56, fontSize: 9, fontWeight: 700, letterSpacing: 0.8, color: kindColor, background: cl.type?.includes('hls') ? C.greenLight : '#FDF4EE', border: `1px solid ${kindColor}`, borderRadius: 3, padding: '1px 5px', textAlign: 'center' }}>{kindLabel}</span>
                          <span style={{ minWidth: 130, color: C.text, fontWeight: 600 }}>{cl.ip || '—'}</span>
                          <span style={{ color: C.muted, fontSize: 11, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={cl.pageUrl || ''}>
                            {cl.pageUrl ? cl.pageUrl.replace(/^https?:\/\//, '').split('?')[0] : (cl.url || '')}
                          </span>
                          <span style={{ color: C.faint, fontSize: 11, flexShrink: 0 }}>{sec}s</span>
                          <span style={{ color: C.faint, fontSize: 11, flexShrink: 0, minWidth: 50, textAlign: 'right' }}>
                            {(cl.send_kbps ?? 0) > 0 ? `${cl.send_kbps}↓` : ''}{(cl.recv_kbps ?? 0) > 0 ? ` ${cl.recv_kbps}↑` : ''}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                )
              }

              {/* ffmpeg stderr log */}
              <span style={{ ...label, marginBottom: 8, marginTop: 12 }}>ffmpeg Log (letzte 100 Zeilen)</span>
              <div style={{ background: '#1a1509', borderRadius: 5, padding: '10px 12px', maxHeight: 260, overflowY: 'auto', fontFamily: 'monospace', fontSize: 11, color: '#c8f064', lineHeight: 1.6 }}>
                {streamLog.length === 0
                  ? <span style={{ color: '#6B5D4F' }}>Kein Log</span>
                  : streamLog.slice().reverse().map((l, i) => (
                      <div key={i} style={{ color: l.startsWith('[studio]') ? '#D3BC76' : l.toLowerCase().includes('error') || l.includes('failed') ? '#f06464' : '#c8f064' }}>{l}</div>
                    ))
                }
              </div>
            </div>
          )}

          {/* Active timers */}
          <div style={card}>
            <span style={label}>Aktive Timer ({status.scheduled.length})</span>
            {status.scheduled.length === 0
              ? <div style={{ color: C.faint, fontSize: 12 }}>Keine geplanten Streams</div>
              : status.scheduled
                  .slice()
                  .sort((a, b) => new Date(a.datetime).getTime() - new Date(b.datetime).getTime())
                  .map((j, i, arr) => {
                    const isLive = j.mode === 'live'
                    const localTime = new Date(j.datetime).toLocaleString('de-DE', { timeZone: 'Europe/Berlin', weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
                    const minutesLeft = Math.round((new Date(j.datetime).getTime() - Date.now()) / 60000)
                    const isRunningThisSlot = status.running && minutesLeft <= 0 && minutesLeft > -5 && status.info?.filename === j.filename
                    const fileIdx = files.findIndex(f => f.name === j.filename)
                    return (
                      <div key={j.id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '10px 0', borderBottom: i < arr.length - 1 ? `1px solid ${C.border}` : 'none' }}>
                        {isLive ? (
                          <div style={{ width: 48, height: 48, borderRadius: 4, background: C.redLight, border: `1px solid ${C.red}`, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 22, flexShrink: 0 }}>🔴</div>
                        ) : (
                          <ThumbnailImg name={j.filename ?? ''} size={48} />
                        )}
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 12, fontWeight: 600, color: isLive ? C.red : C.text, marginBottom: 2 }}>
                            {isLive ? 'Live — manuell via OBS starten' : (
                              <>
                                {fileIdx >= 0 ? <span style={{ color: C.faint, marginRight: 6 }}>#{fileIdx + 1}</span> : null}
                                {j.filename}
                              </>
                            )}
                          </div>
                          <div style={{ fontSize: 11, color: C.green, fontWeight: 600 }}>{localTime}</div>
                        </div>
                        <div style={{ textAlign: 'right' as const, flexShrink: 0 }}>
                          <div style={{ fontSize: 11, color: C.faint, marginBottom: 4 }}>{isRunningThisSlot ? '▶ läuft' : minutesLeft > 0 ? `in ${minutesLeft} min` : 'gleich'}</div>
                          <button onClick={() => askDeleteSlot(j)} style={btnSmall('danger')} title="Loeschen oder live schalten">Löschen</button>
                        </div>
                      </div>
                    )
                  })
            }
          </div>
        </div>
        {/* Flask Console */}
        <div style={card}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
            <span style={label}>Flask Konsole</span>
            <span style={{ fontSize: 10, color: C.faint }}>
              auto-refresh 5s
            </span>
          </div>

          {!flaskStatus ? (
            <div style={{ color: C.faint, fontSize: 12 }}>Wird geladen …</div>
          ) : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10, marginBottom: 14 }}>
                <Stat label="Status" value={flaskStatus.streamRunning ? 'Streamt' : 'Bereit'}
                  accent={flaskStatus.streamRunning ? C.green : C.faint} />
                <Stat label="PID" value={String(flaskStatus.pid)} />
                <Stat label="Uptime" value={fmtUptime(flaskStatus.uptimeSeconds)} />
                <Stat label="ffmpeg-Prozesse" value={String(flaskStatus.ffmpegCount)}
                  accent={flaskStatus.ffmpegCount > 0 ? C.orange : C.faint} />
                <Stat label="Aktive Uploads" value={String(flaskStatus.activeUploads)}
                  accent={flaskStatus.activeUploads > 0 ? C.goldDark : C.faint} />
                <Stat label="Geplant" value={String(flaskStatus.scheduledCount)} />
                <Stat label="Disk belegt" value={`${flaskStatus.diskUsedPct}%`}
                  sub={fmtBytes(flaskStatus.diskUsed) + ' / ' + fmtBytes(flaskStatus.diskTotal)}
                  accent={flaskStatus.diskUsedPct > 90 ? C.red : flaskStatus.diskUsedPct > 75 ? C.orange : C.faint} />
                <Stat label="Letzter Stream" value={flaskStatus.lastInfo?.filename || '—'}
                  sub={flaskStatus.lastInfo?.filename ? '' : ''} truncate />
              </div>

              <div style={{ borderTop: `1px solid ${C.border}`, paddingTop: 12, display: 'flex', flexWrap: 'wrap' as const, gap: 8 }}>
                <ActionBtn label="SRS resetten" busy={flaskBusy === 'srs'} disabled={!!flaskBusy}
                  onClick={async () => {
                    if (!confirm('Alle Publisher im SRS-Container kicken?')) return
                    setFlaskBusy('srs')
                    const res = await apiCall('/srs/force-reset', { method: 'POST' })
                    if (res.ok) {
                      const d = res.data || {}
                      const n = d.killed_count ?? (Array.isArray(d.killed) ? d.killed.length : 0)
                      flashPersist(n > 0 ? `SRS reset: ${n} ffmpeg beendet` : 'SRS reset (nichts zu killen)')
                    } else {
                      flashPersist(`SRS reset fehlgeschlagen: ${res.error}`)
                    }
                    setFlaskBusy(null); loadFlaskStatus(); loadStatus()
                  }} />
                <ActionBtn label="Uploads zurücksetzen" busy={flaskBusy === 'uploads'} disabled={!!flaskBusy}
                  onClick={async () => {
                    if (flaskStatus.activeUploads === 0) { flash('Keine aktiven Uploads'); return }
                    if (!confirm(`${flaskStatus.activeUploads} Upload-Session(s) verwerfen?`)) return
                    setFlaskBusy('uploads')
                    const res = await apiCall('/flask/clear-uploads', { method: 'POST' })
                    if (res.ok) flashPersist(`${res.data.cleared} Upload-Session(s) verworfen`)
                    else flashPersist(`Uploads zurücksetzen fehlgeschlagen: ${res.error}`)
                    setFlaskBusy(null); loadFlaskStatus(); loadUploads()
                  }} />
                <ActionBtn label="Alle Pläne löschen" busy={flaskBusy === 'schedules'} disabled={!!flaskBusy}
                  danger
                  onClick={async () => {
                    if (flaskStatus.scheduledCount === 0) { flash('Keine Pläne'); return }
                    if (!confirm(`Alle ${flaskStatus.scheduledCount} geplanten Streams abbrechen? Dies lässt sich nicht rückgängig machen.`)) return
                    setFlaskBusy('schedules')
                    const res = await apiCall('/flask/clear-schedules', { method: 'POST' })
                    if (res.ok) flashPersist(`${res.data.cancelled} Plan(s) abgebrochen`)
                    else flashPersist(`Pläne löschen fehlgeschlagen: ${res.error}`)
                    setFlaskBusy(null); loadFlaskStatus(); loadStatus()
                  }} />
              </div>
            </>
          )}
        </div>

        {/* Webinar */}
        <div style={{ gridColumn: '1 / -1' }}>
          <WebinarPanel
            API={API}
            files={files}
            cardStyle={card}
            labelStyle={label}
            btnPrimary={btnPrimary}
            btnSmall={btnSmall}
            inputStyle={inputStyle}
            flash={flash}
            onUpload={(f) => doUpload(f)}
            uploading={uploading}
          />
        </div>
      </div>

      {/* GDrive Browser */}
      <GDriveBrowser cardStyle={card} labelStyle={label} btnSmall={btnSmall} API={API} onAdded={loadFiles} ytDeleted={ytDeleted} />
    </div>
  )
}


// ── Webinar panel ────────────────────────────────────────────────────────────
// Faellt der Horizont der Serie auf weniger als diese Tage, fuellt das
// Studio beim Oeffnen automatisch nach.
const TOP_UP_AFTER_MS = 3 * 24 * 60 * 60 * 1000
type WebinarState = {
  id: string
  filename: string
  title: string
  description: string
  startsAt: string | null
  endsAt: string | null
  duration: number
  updatedAt: string | null
}

function isoToLocalInput(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  // Europe/Berlin - wie alle anderen Zeitangaben im Studio. Ohne timeZone
  // zeigte das Formular die Browser-Zeitzone (1 h zu frueh bei CET).
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(d)
  const get = (t: string) => parts.find(x => x.type === t)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
}

function fmtWindow(starts?: string | null, ends?: string | null): string {
  const opts: Intl.DateTimeFormatOptions = {
    weekday: 'short', day: '2-digit', month: '2-digit',
    hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Berlin',
  }
  const fmt = new Intl.DateTimeFormat('de-DE', opts)
  const s = starts ? fmt.format(new Date(starts)) : '—'
  const e = ends ? fmt.format(new Date(ends)) : '—'
  return `${s} → ${e}`
}

function webinarPhaseOf(w: WebinarState, nowMs: number): { text: string; color: string; bg: string } {
  const s = w.startsAt ? Date.parse(w.startsAt) : NaN
  const e = w.endsAt ? Date.parse(w.endsAt) : NaN
  if (Number.isFinite(s) && nowMs < s) return { text: 'Startet später', color: C.orange, bg: '#FDF4EE' }
  if (Number.isFinite(e) && nowMs > e) return { text: 'Beendet', color: C.faint, bg: C.bg }
  if (Number.isFinite(s)) return { text: 'Läuft jetzt', color: C.green, bg: C.greenLight }
  return { text: 'Ohne Zeitlimit', color: C.faint, bg: C.bg }
}

// One person who booked a webinar slot, with the time she came in.
type WebinarAttendeeRow = {
  email: string
  name: string
  registeredAt: string
  joinedAt: string | null
  lastSeenAt: string | null
  watchedMinutes: number
  live: boolean
}

function fmtClock(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('de-DE', {
    timeZone: 'Europe/Berlin',
    hour: '2-digit',
    minute: '2-digit',
  })
}

// A slot counts as archived once its window is over.
function isPastSlot(w: WebinarState, nowMs: number): boolean {
  const raw = w.endsAt || w.startsAt
  if (!raw) return false
  const end = Date.parse(raw)
  return Number.isFinite(end) && end < nowMs
}

function WebinarPanel({
  API, files, cardStyle, labelStyle, btnPrimary, btnSmall, inputStyle,
  flash, onUpload, uploading,
}: {
  API: string
  files: FileEntry[]
  cardStyle: React.CSSProperties
  labelStyle: React.CSSProperties
  btnPrimary: (danger?: boolean) => React.CSSProperties
  btnSmall: (variant?: 'gold' | 'danger' | 'ghost') => React.CSSProperties
  inputStyle: React.CSSProperties
  flash: (m: string, persist?: boolean) => void
  onUpload: (file: File) => void
  uploading: boolean
}) {
  const [items, setItems] = useState<WebinarState[]>([])
  const [registrations, setRegistrations] = useState<Record<string, number>>({})
  const [attendees, setAttendees] = useState<Record<string, WebinarAttendeeRow[]>>({})
  const [liveViewers, setLiveViewers] = useState<Record<string, number>>({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const [filename, setFilename] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [startsAt, setStartsAt] = useState('')
  const [endsAt, setEndsAt] = useState('')
  const [busy, setBusy] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // ── Serie: ein Video, mehrere Uhrzeiten, jeden Tag ─────────────────────
  const [mode, setMode] = useState<'single' | 'daily'>('single')
  const [seriesFilename, setSeriesFilename] = useState('')
  const [seriesTitle, setSeriesTitle] = useState('')
  const [seriesTimes, setSeriesTimes] = useState<string[]>(['10:00', '14:00', '18:00'])
  const [seriesDays, setSeriesDays] = useState(14)
  const [seriesWindow, setSeriesWindow] = useState(60)
  const [seriesStatus, setSeriesStatus] = useState<{
    count: number
    horizon: string | null
    configured: boolean
  }>({ count: 0, horizon: null, configured: false })

  const loadSeries = useCallback(async () => {
    try {
      const res = await fetch('/api/webinar/series', { cache: 'no-store' })
      if (!res.ok) return
      const data = await res.json()
      const cfg = data?.config ?? null
      setSeriesStatus({
        count: Number(data?.count) || 0,
        horizon: data?.horizon ?? null,
        configured: Boolean(cfg),
      })
      if (cfg) {
        setSeriesFilename(cfg.filename ?? '')
        setSeriesTitle(cfg.title ?? '')
        setSeriesTimes(Array.isArray(cfg.times) && cfg.times.length ? cfg.times : ['10:00', '14:00', '18:00'])
        setSeriesDays(Number(cfg.days) || 14)
        setSeriesWindow(Number(cfg.windowMinutes) || 60)
      }
    } catch { /* Serie optional */ }
  }, [])

  const load = useCallback(async () => {
    try {
      const res = await fetch(`${API}/webinar`, { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        const list: WebinarState[] = Array.isArray(data?.webinars) ? data.webinars : []
        setItems(list)

        // Anmeldungen pro Slot (kommt aus dem Redis der Website).
        const counts: Record<string, number> = {}
        const rows: Record<string, WebinarAttendeeRow[]> = {}
        const live: Record<string, number> = {}
        await Promise.all(
          list.map(async (w) => {
            try {
              const r = await fetch(`/api/webinar/${encodeURIComponent(w.id)}`, { cache: 'no-store' })
              if (r.ok) {
                const d = await r.json()
                counts[w.id] = Number(d?.registrations) || 0
                rows[w.id] = Array.isArray(d?.attendees) ? (d.attendees as WebinarAttendeeRow[]) : []
                live[w.id] = Number(d?.liveViewers) || 0
              }
            } catch { /* Zaehler optional */ }
          }),
        )
        setRegistrations(counts)
        setAttendees(rows)
        setLiveViewers(live)
      }
    } catch { /* Studio nicht erreichbar */ }
    setLoaded(true)
  }, [API])

  const copyText = useCallback(
    async (text: string, label: string) => {
      try {
        await navigator.clipboard.writeText(text)
        flash(`${label} kopiert`, true)
      } catch {
        flash('Kopieren nicht moeglich', true)
      }
    },
    [flash],
  )

  const copySlotLink = useCallback(
    (w: WebinarState) => {
      const origin = window.location.origin
      const t = w.startsAt ? `&t=${encodeURIComponent(w.startsAt)}` : ''
      copyText(`${origin}/webinar?slot=${encodeURIComponent(w.id)}${t}`, 'Termin-Link')
    },
    [copyText],
  )

  // Laeuft der Horizont der Serie bald aus, wird automatisch nachgefuellt -
  // so bleiben die taeglichen Termine ohne Zutun laufend.
  const autoTopUp = useCallback(async () => {
    try {
      const res = await fetch('/api/webinar/series', { cache: 'no-store' })
      if (!res.ok) return
      const data = await res.json()
      if (!data?.config) return
      const horizonMs = data?.horizon ? Date.parse(data.horizon) : 0
      if (!Number.isFinite(horizonMs) || horizonMs >= Date.now() + TOP_UP_AFTER_MS) return
      const topUp = await fetch('/api/webinar/series', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      if (!topUp.ok) return
      const done = await topUp.json().catch(() => ({}))
      flash(`Termine automatisch aufgefüllt (${Number(done.total) || 0} Termine)`, true)
      load()
    } catch { /* Nachschub optional */ }
  }, [flash, load])

  useEffect(() => { load(); loadSeries() }, [load, loadSeries])
  // While a webinar runs, the attendee list and the viewer count change.
  useEffect(() => {
    const timer = setInterval(() => { load() }, 15_000)
    return () => clearInterval(timer)
  }, [load])
  useEffect(() => { autoTopUp() }, [autoTopUp])

  const resetForm = () => {
    setEditingId(null)
    setFilename('')
    setTitle('')
    setDescription('')
    setStartsAt('')
    setEndsAt('')
  }

  const startEdit = (w: WebinarState) => {
    setEditingId(w.id)
    setFilename(w.filename)
    setTitle(w.title ?? '')
    setDescription(w.description ?? '')
    setStartsAt(isoToLocalInput(w.startsAt))
    setEndsAt(isoToLocalInput(w.endsAt))
  }

  const save = async () => {
    if (!filename) { flash('Bitte ein Video auswählen'); return }
    if (!startsAt) { flash('Bitte eine Startzeit setzen'); return }
    if (endsAt && new Date(endsAt).getTime() <= new Date(startsAt).getTime()) {
      flash('Endzeit muss nach der Startzeit liegen'); return
    }
    setBusy(true)
    try {
      const body = {
        filename,
        title: title || undefined,
        description: description || undefined,
        startsAt: startsAt ? new Date(startsAt).toISOString() : '',
        endsAt: endsAt ? new Date(endsAt).toISOString() : '',
      }
      const url = editingId ? `${API}/webinar/${encodeURIComponent(editingId)}` : `${API}/webinar`
      const res = await fetch(url, {
        method: editingId ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const text = await res.text()
      if (!res.ok) {
        let msg = text
        try { msg = JSON.parse(text).error ?? text } catch { /* plain text */ }
        flash(`Webinar speichern fehlgeschlagen: ${msg}`)
      } else {
        flash(editingId ? 'Webinar aktualisiert' : 'Webinar eingeplant', true)
        resetForm()
        load()
      }
    } catch {
      flash('Webinar speichern fehlgeschlagen: Netzwerkfehler')
    } finally {
      setBusy(false)
    }
  }

  const remove = async (w: WebinarState) => {
    if (!confirm(`Webinar „${w.title || w.filename}" entfernen?`)) return
    setBusy(true)
    try {
      const res = await fetch(`${API}/webinar/${encodeURIComponent(w.id)}`, { method: 'DELETE' })
      if (!res.ok) { flash('Entfernen fehlgeschlagen'); return }
      flash('Webinar entfernt', true)
      if (editingId === w.id) resetForm()
      load()
    } catch {
      flash('Entfernen fehlgeschlagen: Netzwerkfehler')
    } finally {
      setBusy(false)
    }
  }

  const now = Date.now()

  const seriesAction = async (action: 'generate' | 'fill' | 'delete') => {
    setBusy(true)
    try {
      if (action === 'delete') {
        const res = await fetch('/api/webinar/series', { method: 'DELETE' })
        if (!res.ok) { flash('Serie konnte nicht gelöscht werden'); return }
        const data = await res.json().catch(() => ({}))
        flash(`Serie gelöscht (${Number(data?.removed) || 0} Termine)`, true)
        setSeriesStatus({ count: 0, horizon: null, configured: false })
        load()
        return
      }

      const body = action === 'generate'
        ? {
            filename: seriesFilename,
            title: seriesTitle,
            times: seriesTimes,
            days: seriesDays,
            windowMinutes: seriesWindow,
          }
        : {}
      const res = await fetch('/api/webinar/series', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({})) as {
        ok?: boolean
        created?: number
        removed?: number
        total?: number
        error?: string
        errors?: string[]
      }
      if (!res.ok) {
        flash(`Serie fehlgeschlagen: ${data.error ?? res.status}`)
        return
      }
      const created = Number(data.created) || 0
      const removed = Number(data.removed) || 0
      const total = Number(data.total) || 0
      const problems = Array.isArray(data.errors) ? data.errors.length : 0
      flash(
        problems > 0
          ? `Serie erstellt: ${total} Termine, ${problems} Fehler`
          : `Serie erstellt: ${total} Termine (${created} neu, ${removed} ersetzt)`,
        true,
      )
      await loadSeries()
      load()
    } catch {
      flash('Serie fehlgeschlagen: Netzwerkfehler')
    } finally {
      setBusy(false)
    }
  }

  const renderSlot = (w: WebinarState) => {
    const ph = webinarPhaseOf(w, now)
    const isEditing = editingId === w.id
    return (
              <div
                key={w.id}
                style={{
                  border: `1px solid ${isEditing ? C.goldDark : C.border}`,
                  borderRadius: 6,
                  background: isEditing ? '#F5EDD8' : C.bg,
                  padding: 12,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13, fontWeight: 600, flex: 1, minWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {w.title || w.filename}
                  </span>
                  <span style={{ fontSize: 10, fontWeight: 700, letterSpacing: 0.8, color: ph.color, background: ph.bg, border: `1px solid ${ph.color}`, borderRadius: 3, padding: '2px 7px' }}>
                    {ph.text}
                  </span>
                  <button style={btnSmall(isEditing ? 'gold' : 'ghost')} onClick={() => (isEditing ? resetForm() : startEdit(w))} disabled={busy}>
                    {isEditing ? 'Abbrechen' : 'Bearbeiten'}
                  </button>
                  <button style={btnSmall('danger')} onClick={() => remove(w)} disabled={busy}>
                    Löschen
                  </button>
                </div>
                <div style={{ fontSize: 11, color: C.muted, marginTop: 5 }}>
                  {fmtWindow(w.startsAt, w.endsAt)} · {w.filename}
                  {w.duration > 0 ? ` · ${fmtDuration(w.duration)}` : ''}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 11, color: C.muted }}>
                    Anmeldungen: <strong style={{ color: C.text }}>{registrations[w.id] ?? 0}</strong>
                  </span>
                  {liveViewers[w.id] ? (
                    <span style={{ fontSize: 11, color: C.green, fontWeight: 700 }}>
                      · schauen jetzt: {liveViewers[w.id]}
                    </span>
                  ) : null}
                  <button style={btnSmall('ghost')} onClick={() => copySlotLink(w)} disabled={busy}>
                    Termin-Link kopieren
                  </button>
                  <button
                    style={btnSmall('ghost')}
                    onClick={() => copyText(`${window.location.origin}/webinar`, 'Anmelde-Link')}
                    disabled={busy}
                  >
                    Anmelde-Link kopieren
                  </button>
                </div>
                {(attendees[w.id]?.length ?? 0) > 0 && (
                  <div
                    style={{
                      marginTop: 8,
                      paddingTop: 8,
                      borderTop: `1px solid ${C.border}`,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 3,
                    }}
                  >
                    {attendees[w.id].map(a => (
                      <div
                        key={a.email}
                        style={{
                          fontSize: 11,
                          color: a.live ? C.text : C.muted,
                          display: 'flex',
                          gap: 6,
                          flexWrap: 'wrap',
                          alignItems: 'center',
                        }}
                      >
                        <span style={{ fontWeight: 600 }}>{a.name || a.email}</span>
                        <span>
                          {a.joinedAt ? `dabei seit ${fmtClock(a.joinedAt)}` : 'noch nicht dabei'}
                        </span>
                        {a.watchedMinutes > 0 ? <span>· {a.watchedMinutes} Min. geschaut</span> : null}
                        {a.live ? (
                          <span style={{ color: C.green, fontWeight: 700 }}>· schaut gerade</span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                )}
              </div>
    )
  }

  const activeSlots = items.filter(w => !isPastSlot(w, now))
  const archivedSlots = items.filter(w => isPastSlot(w, now))

  return (
    <div style={{ ...cardStyle }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
        <span style={{ ...labelStyle, marginBottom: 0 }}>Webinar ({activeSlots.length})</span>
        {archivedSlots.length > 0 ? (
          <span style={{ fontSize: 11, color: C.faint }}>Archiv: {archivedSlots.length}</span>
        ) : null}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <a href="/webinar" target="_blank" rel="noreferrer" style={{ ...btnSmall('ghost'), textDecoration: 'none' }}>
            Anmeldung öffnen ↗
          </a>
          <a href="/webinar" target="_blank" rel="noreferrer" style={{ ...btnSmall('ghost'), textDecoration: 'none' }}>
            Seite öffnen ↗
          </a>
          <button style={btnSmall('gold')} onClick={resetForm} disabled={busy}>
            + Neues Webinar
          </button>
          <button style={btnSmall('ghost')} onClick={load} disabled={busy}>Neu laden</button>
        </div>
      </div>

      <p style={{ fontSize: 12, color: C.muted, margin: '0 0 10px', lineHeight: 1.7 }}>
        Das Video läuft auf der öffentlichen Seite <strong>/webinar</strong> nur innerhalb des eingestellten
        Zeitfensters (vor dem Start und nach dem Ende wird nichts ausgeliefert). Jeder Eintrag ist ein
        Termin-Slot; mehrere Slots mit demselben Video sind parallel planbar.
      </p>
      <p style={{ fontSize: 12, color: C.muted, margin: '0 0 16px', lineHeight: 1.7 }}>
        Das Webinar ist ein bezahltes Produkt: Interessenten melden sich über
        <strong>/webinar</strong> an (29&nbsp;€) und bekommen per Mail ihren persönlichen
        Zugangslink, der genau auf diesen Termin zeigt.
      </p>

      {/* Scheduled list */}
      {activeSlots.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 20 }}>
          {activeSlots.map(renderSlot)}
        </div>
      )}

      {/* Archiv: abgelaufene Termine, eingeklappt */}
      {archivedSlots.length > 0 && (
        <details
          style={{
            marginBottom: 20,
            border: `1px solid ${C.border}`,
            borderRadius: 6,
            background: C.bg,
          }}
        >
          <summary
            style={{
              cursor: 'pointer',
              padding: 12,
              fontSize: 13,
              fontWeight: 600,
              color: C.muted,
            }}
          >
            Archiv · {archivedSlots.length} alte Termine — aufklappen
          </summary>
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              padding: '0 12px 12px',
            }}
          >
            {archivedSlots.map(renderSlot)}
          </div>
        </details>
      )}
      {loaded && items.length === 0 && (
        <div style={{ color: C.faint, fontSize: 13, marginBottom: 16 }}>
          Noch kein Webinar geplant — unten ein neues anlegen.
        </div>
      )}

      {/* Modus: einzelner Termin oder tägliche Serie */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }}>
        <button style={btnSmall(mode === 'single' ? 'gold' : 'ghost')} onClick={() => setMode('single')} disabled={busy}>
          Einzeltermin
        </button>
        <button
          style={btnSmall(mode === 'daily' ? 'gold' : 'ghost')}
          onClick={() => { setMode('daily'); loadSeries() }}
          disabled={busy}
        >
          Tägliche Termine (3× pro Tag)
        </button>
      </div>

      {mode === 'single' ? (
      <div
        style={{
          border: `1px solid ${editingId ? C.goldDark : C.border}`,
          borderRadius: 6,
          padding: 14,
          background: editingId ? '#F5EDD8' : 'transparent',
        }}
      >
        <span style={{ ...labelStyle, marginBottom: 12 }}>
          {editingId ? 'Webinar bearbeiten' : 'Neues Webinar planen'}
        </span>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
          <div style={{ gridColumn: '1 / -1' }}>
            <span style={labelStyle}>Video</span>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <select
                value={filename}
                onChange={e => setFilename(e.target.value)}
                style={{ ...inputStyle, flex: '1 1 260px', minWidth: 0 }}
              >
                <option value="">— Video aus der Mediathek wählen —</option>
                {files.map(f => (
                  <option key={f.name} value={f.name}>
                    {f.name}{f.duration ? ` · ${fmtDuration(f.duration)}` : ''}
                  </option>
                ))}
              </select>
              <button style={btnSmall('gold')} onClick={() => fileInputRef.current?.click()} disabled={uploading}>
                {uploading ? 'Lädt…' : 'Video hochladen'}
              </button>
              <input
                ref={fileInputRef} type="file" accept="video/*" style={{ display: 'none' }}
                onChange={e => {
                  const f = e.target.files?.[0]
                  if (f) onUpload(f)
                  e.target.value = ''
                }}
              />
            </div>
            {files.length === 0 && (
              <p style={{ fontSize: 11, color: C.faint, margin: '8px 0 0' }}>
                Noch keine Dateien vorhanden — lade zuerst ein Video hoch.
              </p>
            )}
          </div>

          <div>
            <span style={labelStyle}>Start</span>
            <input
              type="datetime-local" value={startsAt} onChange={e => setStartsAt(e.target.value)}
              style={{ ...inputStyle, width: '100%' }}
            />
          </div>

          <div>
            <span style={labelStyle}>Ende (optional)</span>
            <input
              type="datetime-local" value={endsAt} onChange={e => setEndsAt(e.target.value)}
              style={{ ...inputStyle, width: '100%' }}
            />
          </div>

          <div>
            <span style={labelStyle}>Titel (optional)</span>
            <input
              type="text" value={title} onChange={e => setTitle(e.target.value)}
              placeholder="z. B. Kriya des Monats"
              style={{ ...inputStyle, width: '100%' }}
            />
          </div>

          <div>
            <span style={labelStyle}>Beschreibung (optional)</span>
            <input
              type="text" value={description} onChange={e => setDescription(e.target.value)}
              placeholder="Kurzbeschreibung für die Seite"
              style={{ ...inputStyle, width: '100%' }}
            />
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
          <button style={btnPrimary()} onClick={save} disabled={busy || !loaded}>
            {busy ? 'Speichert…' : editingId ? 'Änderungen speichern' : 'Webinar einplanen'}
          </button>
          {editingId && (
            <button style={btnSmall('ghost')} onClick={resetForm} disabled={busy}>Abbrechen</button>
          )}
        </div>
      </div>
      ) : (
      /* ── Serie: ein Video, mehrere Uhrzeiten, jeden Tag ───────────────── */
      <div style={{ border: `1px solid ${C.border}`, borderRadius: 6, padding: 14 }}>
        <span style={{ ...labelStyle, marginBottom: 12 }}>Tägliche Termine</span>

        <p style={{ fontSize: 12, color: C.muted, margin: '0 0 14px', lineHeight: 1.7 }}>
          Ein Video, mehrere Uhrzeiten pro Tag. Jeder Termin ist ein eigener Slot mit eigenem
          Link. Auf der Anmeldeseite (<strong>/webinar</strong>) wird der Checkout gezeigt.
          Vorhandene Termine mit demselben Video werden dabei ersetzt -
          auch solche ausserhalb des gewaehlten Zeitraums.
        </p>

        {seriesStatus.configured ? (
          <p style={{ fontSize: 12, color: C.muted, margin: '0 0 14px', lineHeight: 1.7 }}>
            Aktuell geplant: <strong style={{ color: C.text }}>{seriesStatus.count}</strong> Termine
            {seriesStatus.horizon
              ? <> · bis {fmtWindow(seriesStatus.horizon, seriesStatus.horizon).split(' → ')[0]}</>
              : null}
          </p>
        ) : null}

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
          <div style={{ gridColumn: '1 / -1' }}>
            <span style={labelStyle}>Video</span>
            <select
              value={seriesFilename}
              onChange={e => setSeriesFilename(e.target.value)}
              style={{ ...inputStyle, width: '100%' }}
            >
              <option value="">— Video aus der Mediathek wählen —</option>
              {files.map(f => (
                <option key={f.name} value={f.name}>
                  {f.name}{f.duration ? ` · ${fmtDuration(f.duration)}` : ''}
                </option>
              ))}
            </select>
            {files.length === 0 && (
              <p style={{ fontSize: 11, color: C.faint, margin: '8px 0 0' }}>
                Noch keine Dateien vorhanden — lade zuerst ein Video hoch.
              </p>
            )}
          </div>

          <div style={{ gridColumn: '1 / -1' }}>
            <span style={labelStyle}>Uhrzeiten (Europe/Berlin)</span>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
              {seriesTimes.map((t, idx) => (
                <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="time"
                    value={t}
                    onChange={e => {
                      const next = [...seriesTimes]
                      next[idx] = e.target.value
                      setSeriesTimes(next)
                    }}
                    style={{ ...inputStyle, width: 132 }}
                  />
                  {seriesTimes.length > 1 && (
                    <button
                      style={btnSmall('danger')}
                      onClick={() => setSeriesTimes(seriesTimes.filter((_, i) => i !== idx))}
                      disabled={busy}
                      title="Diesen Termin entfernen"
                    >
                      ×
                    </button>
                  )}
                </div>
              ))}
              {seriesTimes.length < 6 && (
                <button
                  style={btnSmall('ghost')}
                  onClick={() => setSeriesTimes([...seriesTimes, '20:00'])}
                  disabled={busy}
                >
                  + Uhrzeit
                </button>
              )}
            </div>
          </div>

          <div>
            <span style={labelStyle}>Tage im Voraus</span>
            <input
              type="number"
              min={1}
              max={60}
              value={seriesDays}
              onChange={e => setSeriesDays(Math.max(1, Math.min(60, Number(e.target.value) || 14)))}
              style={{ ...inputStyle, width: '100%' }}
            />
          </div>

          <div>
            <span style={labelStyle}>Sichtfenster (Minuten)</span>
            <input
              type="number"
              min={1}
              max={600}
              value={seriesWindow}
              onChange={e => setSeriesWindow(Math.max(1, Math.min(600, Number(e.target.value) || 60)))}
              style={{ ...inputStyle, width: '100%' }}
            />
          </div>

          <div>
            <span style={labelStyle}>Titel (optional)</span>
            <input
              type="text"
              value={seriesTitle}
              onChange={e => setSeriesTitle(e.target.value)}
              placeholder="z. B. Soul Path Webinar"
              style={{ ...inputStyle, width: '100%' }}
            />
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
          <button style={btnPrimary()} onClick={() => seriesAction('generate')} disabled={busy || !seriesFilename}>
            {busy ? 'Speichert…' : 'Termine erzeugen'}
          </button>
          <button
            style={btnSmall('gold')}
            onClick={() => seriesAction('fill')}
            disabled={busy || !seriesStatus.configured}
            title="Erzeugt die fehlenden Termine bis zum Ende des Zeitraums neu"
          >
            Auffüllen
          </button>
          <button
            style={btnSmall('danger')}
            onClick={() => {
              if (!confirm('Alle Termine der Serie löschen?')) return
              seriesAction('delete')
            }}
            disabled={busy || !seriesStatus.configured}
          >
            Serie löschen
          </button>
        </div>
      </div>
      )}
    </div>
  )
}

// ── GDrive types ──────────────────────────────────────────────────────────────
type GDriveFile = { name: string; size: number; modtime: string; id: string; in_mediathek: boolean; yt_uploaded?: boolean; yt_url?: string; yt_video_id?: string }

// Small YouTube play-button icon. lit=true = full color (uploaded), lit=false = greyed.
function YouTubeIcon({ size = 18, lit = false, title }: { size?: number; lit?: boolean; title?: string }) {
  const w = size
  const h = Math.round(size * 0.72)
  return (
    <svg width={w} height={h} viewBox="0 0 90 65" aria-label={title ?? (lit ? 'Auf YouTube hochgeladen' : 'YouTube (noch nicht hochgeladen)')}
      style={{
        filter: lit ? 'none' : 'grayscale(1) opacity(0.28)',
        transition: 'filter .25s',
        flexShrink: 0,
        verticalAlign: 'middle',
      }}>
      <rect x="0" y="0" width="90" height="65" rx="14" fill={lit ? '#FF0000' : '#888'} />
      <polygon points="36,18 36,47 70,33" fill="#fff" />
    </svg>
  )
}
type CopyJob = { status: 'running' | 'done' | 'error' | 'already_exists'; progress?: string; error?: string }

function fmtSize(b: number): string {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`
  return `${(b / 1024 ** 2).toFixed(0)} MB`
}

function GDriveLazyThumb({ name, API }: { name: string; API: string }) {
  const ref = React.useRef<HTMLDivElement>(null)
  const [src, setSrc] = React.useState<string | null>(null)
  const [failed, setFailed] = React.useState(false)
  React.useEffect(() => {
    const el = ref.current; if (!el) return
    const obs = new IntersectionObserver(entries => {
      if (entries[0].isIntersecting) {
        setSrc(`${API}/gdrive/thumbnail?name=${encodeURIComponent(name)}`)
        obs.disconnect()
      }
    }, { rootMargin: '100px' })
    obs.observe(el)
    return () => obs.disconnect()
  }, [name, API])
  return (
    <div ref={ref} style={{ width: '100%', aspectRatio: '16/9', background: '#1a1614', borderRadius: 5, overflow: 'hidden', flexShrink: 0 }}>
      {src && !failed
        ? <img src={src} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} onError={() => setFailed(true)} />
        : <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#555', fontSize: 22 }}>▶</div>
      }
    </div>
  )
}

function GDriveBrowser({ cardStyle, labelStyle, btnSmall, API, onAdded, ytDeleted }: {
  cardStyle: React.CSSProperties
  labelStyle: React.CSSProperties
  btnSmall: (v?: 'gold' | 'danger' | 'ghost') => React.CSSProperties
  API: string
  onAdded: () => void
  ytDeleted: Record<string, true>
}) {
  const [open, setOpen] = React.useState(false)
  const [months, setMonths] = React.useState(2)
  const [minSizeMB, setMinSizeMB] = React.useState(500)
  const [files, setFiles] = React.useState<GDriveFile[]>([])
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState('')
  const [jobs, setJobs] = React.useState<Record<string, CopyJob & { name: string }>>({})
  type YtJob = { status: 'starting' | 'running' | 'done' | 'error'; progress: string; video_id?: string; url?: string; error?: string }
  const [ytJobs, setYtJobs] = React.useState<Record<string, YtJob>>({})
  const [markForm, setMarkForm] = React.useState<{ name: string; value: string; saving: boolean; error: string } | null>(null)

  async function saveMarkedUpload(name: string, raw: string) {
    if (!markForm) return
    setMarkForm({ name, value: raw, saving: true, error: '' })
    try {
      const r = await fetch(`${API}/youtube/registry`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: name, url: raw.trim() }),
      })
      const d = await r.json().catch(() => ({} as any))
      if (!r.ok || !d.ok) {
        setMarkForm({ name, value: raw, saving: false, error: d.error || `HTTP ${r.status}` })
        return
      }
      const e = d.entry
      setFiles(prev => prev.map(x => x.name === name ? {
        ...x,
        yt_uploaded: true,
        yt_url: e.url,
        yt_video_id: e.video_id,
      } : x))
      setMarkForm(null)
    } catch (e: any) {
      setMarkForm({ name, value: raw, saving: false, error: e?.message ?? 'Netzwerkfehler' })
    }
  }

  async function load(m = months, minMB = minSizeMB) {
    setLoading(true); setError('')
    try {
      const r = await fetch(`${API}/gdrive/list?months=${m}&min_size_mb=${minMB}`)
      const d = await r.json()
      if (!r.ok) { setError(d.error ?? 'Fehler'); setFiles([]) }
      else setFiles(d.files ?? [])
    } catch { setError('Netzwerkfehler') }
    setLoading(false)
  }

  function toggle() {
    if (!open && files.length === 0) load()
    setOpen(v => !v)
  }

  function changeMonths(m: number) {
    setMonths(m); load(m)
  }

  function changeMinSize(v: number) {
    setMinSizeMB(v); load(months, v)
  }

  async function copyFile(f: GDriveFile) {
    const r = await fetch(`${API}/gdrive/copy`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: f.name }),
    })
    const d = await r.json()
    if (d.status === 'already_exists') {
      setFiles(prev => prev.map(x => x.name === f.name ? { ...x, in_mediathek: true } : x))
      return
    }
    if (d.job_id) {
      setJobs(prev => ({ ...prev, [d.job_id]: { status: 'running', progress: '', name: f.name } }))
      pollJob(d.job_id, f.name)
    }
  }

  function pollJob(jobId: string, name: string) {
    const iv = setInterval(async () => {
      try {
        const r = await fetch(`${API}/gdrive/copy-status?job=${jobId}`)
        const d = await r.json() as CopyJob
        setJobs(prev => ({ ...prev, [jobId]: { ...d, name } }))
        if (d.status === 'done') {
          clearInterval(iv)
          setFiles(prev => prev.map(x => x.name === name ? { ...x, in_mediathek: true } : x))
          onAdded()
        }
        if (d.status === 'error') clearInterval(iv)
      } catch { clearInterval(iv) }
    }, 3000)
  }

  async function uploadToYoutube(f: GDriveFile) {
    if (!f.in_mediathek) { alert('Erst in Mediathek kopieren, dann YouTube-Upload möglich.'); return }
    if (ytJobs[f.name]?.status === 'running' || ytJobs[f.name]?.status === 'starting') return
    setYtJobs(prev => ({ ...prev, [f.name]: { status: 'starting', progress: '0%' } }))
    try {
      const r = await fetch(`${API}/youtube/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: f.name, title: f.name.replace(/\.[^.]+$/, ''), privacy: 'unlisted' }),
      })
      const d = await r.json()
      if (!r.ok || !d.ok || !d.job_id) {
        const errMsg = d.error ?? `HTTP ${r.status}`
        const needsAuth = /authenticate|not authenticated|401/i.test(errMsg + ' ' + r.status)
        setYtJobs(prev => ({
          ...prev,
          [f.name]: needsAuth
            ? { status: 'error', progress: '', error: 'noauth' }
            : { status: 'error', progress: '', error: errMsg }
        }))
        return
      }
      setYtJobs(prev => ({ ...prev, [f.name]: { status: 'running', progress: '0%' } }))
      pollYtJob(d.job_id, f.name)
    } catch (e: any) {
      setYtJobs(prev => ({ ...prev, [f.name]: { status: 'error', progress: '', error: e?.message ?? 'Netzwerkfehler' } }))
    }
  }

  function pollYtJob(serverJobId: string, name: string) {
    const iv = setInterval(async () => {
      try {
        const r = await fetch(`${API}/youtube/jobs/${serverJobId}`)
        const d = await r.json()
        setYtJobs(prev => ({ ...prev, [name]: { status: d.status, progress: d.progress ?? '', video_id: d.video_id, url: d.url, error: d.error } }))
        if (d.status === 'done' && d.video_id) {
          markFileUploaded(name, d.video_id, d.url ?? `https://youtu.be/${d.video_id}`)
          // Also refresh the Mediathek list so its row icon turns red without a manual reload.
          onAdded()
        }
        if (d.status === 'done' || d.status === 'error') clearInterval(iv)
      } catch { clearInterval(iv) }
    }, 4000)
  }

  // Mark a file as uploaded to YouTube on the local GDrive list state
  // (server-side registry is already persisted by the backend).
  function markFileUploaded(name: string, videoId: string, url: string) {
    setFiles(prev => prev.map(x => x.name === name ? {
      ...x,
      yt_uploaded: true,
      yt_video_id: videoId,
      yt_url: url,
    } : x))
  }

  const activeJobs = Object.entries(jobs).filter(([, j]) => j.status === 'running')

  return (
    <div style={{ padding: '0 28px 28px' }}>
      <div style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: open ? 16 : 0 }}>
          <span style={{ ...labelStyle, marginBottom: 0 }}>GDrive Mediathek</span>
          {activeJobs.length > 0 && (
            <span style={{ fontSize: 10, fontWeight: 700, color: '#C8834E', background: 'rgba(200,131,78,.1)', border: '1px solid rgba(200,131,78,.3)', borderRadius: 3, padding: '2px 7px', letterSpacing: 0.6 }}>
              {activeJobs.length} Kopie läuft…
            </span>
          )}
          <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' }}>
            {open && (
              <>
                {[1, 2, 3, 6].map(m => (
                  <button key={m} onClick={() => changeMonths(m)}
                    style={{ ...btnSmall(months === m ? 'gold' : 'ghost'), padding: '3px 9px' }}>
                    {m}M
                  </button>
                ))}
                <select
                  value={minSizeMB}
                  onChange={e => changeMinSize(Number(e.target.value))}
                  title="Mindestgröße in MB"
                  style={{
                    background: 'rgba(155,142,126,0.08)',
                    border: '1px solid rgba(155,142,126,0.25)',
                    color: '#e2e8f0',
                    borderRadius: 4,
                    fontSize: 11,
                    padding: '3px 6px',
                    cursor: 'pointer',
                    outline: 'none',
                  }}
                >
                  {Array.from({ length: 17 }, (_, i) => 100 + i * 50).filter(v => v <= 900).map(v => (
                    <option key={v} value={v} style={{ background: '#0f1117' }}>{v} MB</option>
                  ))}
                </select>
                <button onClick={() => load()} style={btnSmall('ghost')} title="Neu laden">↻</button>
              </>
            )}
            <button onClick={toggle} style={btnSmall('ghost')}>
              {open ? 'Schließen ▲' : 'Öffnen ▼'}
            </button>
          </div>
        </div>

        {open && (
          <>
            {loading && <div style={{ color: '#9B8E7E', fontSize: 12, padding: '8px 0' }}>Lade GDrive-Liste…</div>}
            {error && <div style={{ color: '#A35050', fontSize: 12, padding: '8px 0' }}>{error}</div>}

            {/* Running copies status */}
            {Object.entries(jobs).filter(([, j]) => j.status !== 'done').map(([id, j]) => (
              <div key={id} style={{ marginBottom: 8, padding: '8px 12px', borderRadius: 5, background: j.status === 'error' ? 'rgba(163,80,80,.08)' : 'rgba(74,124,89,.08)', border: `1px solid ${j.status === 'error' ? 'rgba(163,80,80,.2)' : 'rgba(74,124,89,.2)'}`, fontSize: 11 }}>
                <span style={{ fontWeight: 600, color: j.status === 'error' ? '#A35050' : '#4A7C59' }}>
                  {j.status === 'running' ? '⬇ ' : '✗ '}{j.name}
                </span>
                {j.progress && <span style={{ color: '#9B8E7E', marginLeft: 8 }}>{j.progress}</span>}
                {j.error && <span style={{ color: '#A35050', marginLeft: 8 }}>{j.error}</span>}
              </div>
            ))}

            {!loading && !error && files.length === 0 && (
              <div style={{ color: '#9B8E7E', fontSize: 12, padding: '8px 0' }}>Keine Videos gefunden (letzte {months} Monate, ≥{minSizeMB} MB)</div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 12, marginTop: 8 }}>
              {files.map(f => {
                const copying = Object.values(jobs).some(j => j.name === f.name && j.status === 'running')
                const copyErr = Object.values(jobs).find(j => j.name === f.name && j.status === 'error')
                return (
                  <div key={f.name} style={{ background: C.bg, border: `1px solid ${f.in_mediathek ? 'rgba(74,124,89,.35)' : C.border}`, borderRadius: 8, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
                    <GDriveLazyThumb name={f.name} API={API} />
                    <div style={{ padding: '8px 10px', flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: C.text, lineHeight: 1.35, wordBreak: 'break-all' }}>{f.name}</div>
                      <div style={{ fontSize: 10, color: C.faint, display: 'flex', gap: 8 }}>
                        <span>{fmtSize(f.size)}</span>
                        <span>{new Date(f.modtime).toLocaleDateString('de-DE', { day: 'numeric', month: 'short', year: '2-digit' })}</span>
                      </div>
                      {copyErr && <div style={{ fontSize: 10, color: '#A35050' }}>Fehler: {copyErr.error}</div>}
                      <div style={{ marginTop: 4 }}>
                        {f.in_mediathek ? (
                          <span style={{ fontSize: 10, fontWeight: 700, color: '#4A7C59' }}>✓ In Mediathek</span>
                        ) : copying ? (
                          <span style={{ fontSize: 10, color: '#9B8E7E' }}>Wird kopiert…</span>
                        ) : (
                          <button onClick={() => copyFile(f)} style={{ ...btnSmall('gold'), width: '100%', justifyContent: 'center', padding: '5px 0' }}>
                            + Zur Mediathek
                          </button>
                        )}
                      </div>
                      {f.in_mediathek && (() => {
                        const y = ytJobs[f.name]
                        const isLive = y?.status === 'running' || y?.status === 'starting'
                        const isNoauth = y?.status === 'error' && y.error === 'noauth'
                        // Treat as "uploaded" if either the persistent registry says so
                        // OR an in-flight poll just saw status=done with a video_id.
                        const pollDone = y?.status === 'done' && !!y.video_id
                        const liveVideoId = f.yt_video_id || y?.video_id
                        // If YouTube says this video_id is gone, drop it from "lit" so the
                        // user gets a red badge instead of a stale green link.
                        const isYtDeleted = !!liveVideoId && ytDeleted[liveVideoId] === true
                        const lit = (!!f.yt_uploaded || pollDone) && !isYtDeleted
                        const liveUrl = f.yt_url || y?.url || (y?.video_id ? `https://youtu.be/${y.video_id}` : undefined)
                        const shortUrl = ((liveUrl ?? '').replace('https://youtu.be/', '') || liveVideoId || '')
                        const isMarking = markForm?.name === f.name
                        const ytBtnBase = { ...btnSmall('gold'), padding: '4px 10px', fontSize: 11, color: '#2C2416' }
                        const ytBtnRed = { ...btnSmall('danger'), padding: '4px 10px', fontSize: 11 }
                        return (
                          <div style={{ marginTop: 6 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <YouTubeIcon size={22} lit={lit} title={lit ? `Auf YouTube: ${shortUrl}` : isYtDeleted ? `Auf YouTube gelöscht/privat: ${liveVideoId}` : 'Noch nicht auf YouTube'} />
                              {isLive ? (
                                <>
                                  <span style={{ fontSize: 11, fontWeight: 600, color: '#C8834E', flex: 1 }}>⬆ YT {y?.progress || '0%'}</span>
                                  <button onClick={() => uploadToYoutube(f)} style={{ ...ytBtnBase, background: 'transparent', color: '#9B8E7E', borderColor: 'rgba(155,142,126,.25)' }} title="Erneut starten">↻</button>
                                </>
                              ) : isNoauth ? (
                                <button onClick={() => window.open('https://enkra.tail1049ba.ts.net:3501/api/youtube/auth/start', '_blank')}
                                  style={{ ...ytBtnBase, flex: 1, justifyContent: 'center' }}>
                                  🔗 Connect YouTube
                                </button>
                              ) : y?.status === 'error' ? (
                                <>
                                  <span style={{ fontSize: 11, color: '#A35050', flex: 1 }} title={y?.error}>✗ {((y?.error || 'Fehler') as string).slice(0, 32)}</span>
                                  <button onClick={() => uploadToYoutube(f)} style={ytBtnBase}>↻</button>
                                </>
                              ) : lit ? (
                                <>
                                  <a href={liveUrl} target="_blank" rel="noreferrer"
                                    style={{ fontSize: 11, fontWeight: 600, color: '#4A7C59', textDecoration: 'none', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                                    title={`YouTube: ${liveUrl}`}>
                                    ✓ YouTube: {shortUrl}
                                  </a>
                                  <button onClick={() => uploadToYoutube(f)} style={ytBtnBase} title="Erneut hochladen">↻ Erneut</button>
                                </>
                              ) : isYtDeleted ? (
                                <>
                                  <span style={{ fontSize: 11, color: '#A35050', flex: 1, fontWeight: 600 }}
                                    title={`Auf YouTube gelöscht oder privat: ${liveVideoId}`}>
                                    ✗ gelöscht
                                  </span>
                                  <button onClick={() => uploadToYoutube(f)} style={ytBtnRed} title="Erneut auf YouTube hochladen">↻ Erneut</button>
                                </>
                              ) : (
                                <>
                                  <button onClick={() => uploadToYoutube(f)}
                                    title="Upload zu YouTube (unlisted, Kanal UCzwnk2e…VMQ)"
                                    style={{ ...ytBtnBase, flex: 1, justifyContent: 'center' }}>
                                    ↑ Hochladen
                                  </button>
                                  <button onClick={() => setMarkForm({ name: f.name, value: '', saving: false, error: '' })}
                                    title="Manuell als bereits hochgeladen markieren"
                                    style={{ background: 'none', border: '1px solid rgba(155,142,126,.25)', color: '#9B8E7E', borderRadius: 3, padding: '3px 8px', fontSize: 11, lineHeight: 1, cursor: 'pointer' }}>
                                    ✎
                                  </button>
                                </>
                              )}
                            </div>
                            {isMarking && (
                              <div style={{ marginTop: 6, padding: '8px 10px', borderRadius: 5, background: 'rgba(211,188,118,.08)', border: '1px solid rgba(211,188,118,.3)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                                <div style={{ fontSize: 10, fontWeight: 600, color: '#6B5D4F', letterSpacing: 0.6, textTransform: 'uppercase' }}>Bereits auf YouTube?</div>
                                <input
                                  autoFocus
                                  placeholder="Video-ID oder youtu.be/…"
                                  value={markForm?.value ?? ''}
                                  onChange={e => markForm && setMarkForm({ ...markForm, value: e.target.value, error: '' })}
                                  onKeyDown={e => { if (e.key === 'Enter') saveMarkedUpload(f.name, (e.target as HTMLInputElement).value); if (e.key === 'Escape') setMarkForm(null) }}
                                  style={{ width: '100%', padding: '5px 8px', fontSize: 12, borderRadius: 3, border: '1px solid rgba(211,188,118,.4)', background: '#FDFBF8', color: '#2C2416', outline: 'none', boxSizing: 'border-box' }}
                                />
                                <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                                  <button onClick={() => setMarkForm(null)} style={{ ...btnSmall('ghost'), padding: '3px 9px' }}>Abbrechen</button>
                                  <button onClick={() => saveMarkedUpload(f.name, markForm?.value ?? '')}
                                    disabled={markForm?.saving || !(markForm?.value ?? '').trim()}
                                    style={{ ...btnSmall('gold'), padding: '3px 9px', opacity: (markForm?.saving || !(markForm?.value ?? '').trim()) ? 0.5 : 1, cursor: (markForm?.saving || !(markForm?.value ?? '').trim()) ? 'not-allowed' : 'pointer' }}>
                                    {markForm?.saving ? '…' : 'Speichern'}
                                  </button>
                                </div>
                                {markForm?.error && <div style={{ fontSize: 10, color: '#A35050' }}>{markForm.error}</div>}
                              </div>
                            )}
                          </div>
                        )
                      })()}
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
