import { auth, currentUser } from '@clerk/nextjs/server'
import { NextResponse } from 'next/server'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

// Flag-Datei: wird vom 05:00-Cronjob gelesen. Wenn sie existiert, darf die
// Routine die Videos der Slots neu auswuerfeln; sonst repariert sie nur
// kaputte Slots.
const SCRIPT = '/opt/kyt-seo/scripts/kyt-slot-repair.py'

async function isAdmin(): Promise<boolean> {
  const { userId } = await auth()
  if (!userId) return false
  const user = await currentUser()
  return (user?.publicMetadata as any)?.role === 'admin'
}

export async function GET() {
  if (!await isAdmin()) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  try {
    const { stdout } = await execFileAsync('/usr/bin/python3', [SCRIPT, '--flag-state'])
    const enabled = /:\s*AN\s*$/m.test(stdout) || stdout.includes('ist AN')
    return NextResponse.json({ enabled })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Flag-Status nicht lesbar' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  if (!await isAdmin()) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  let enabled = false
  try {
    const body = await req.json()
    enabled = !!body?.enabled
  } catch {
    return NextResponse.json({ error: 'Ungueltiger Request-Body' }, { status: 400 })
  }
  try {
    const args = [SCRIPT, enabled ? '--set-flag' : '--clear-flag']
    await execFileAsync('/usr/bin/python3', args)
    return NextResponse.json({ ok: true, enabled })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || 'Flag konnte nicht gesetzt werden' }, { status: 500 })
  }
}
