#!/usr/bin/env python3
"""
KYT Slot-Repair - repariert Studio-Slots, deren Videodatei nicht mehr existiert.

Hintergrund:
  Der Slot-Filler plant Video-Slots mit einem Dateinamen aus der Mediathek.
  Wird eine Datei spaeter durch die GDrive-Sync entfernt, zeigt der Slot weiter
  auf den alten Namen. Beim Ausloesen bricht ffmpeg mit Exit-Code 1 ab und der
  Stream faellt komplett aus (kein Publish in SRS).

Standard-Verhalten (Cron 05:00):
  NUR kaputte Slots reparieren. Bestehende, gesunde Slots bleiben unangetastet -
  die Videos werden nicht taeglich neu ausgewuerfelt. Das haengt an der
  Studio-Option "Taeglich neu belegen" (Flag-Datei).

Modi:
  Default        nur kaputte Slots reparieren (kein Neu-Belegen)
  --replan       ALLE Video-Slots ab morgen neu belegen (nur manuell/cron mit Flag)
  --set-flag     Studio-Option "Taeglich neu belegen" einschalten
  --clear-flag   Studio-Option "Taeglich neu belegen" ausschalten
  --flag-state   Flag-Status anzeigen

Idempotent: laeuft taeglich, aendert nur, was wirklich kaputt ist.

Aufruf: kyt-slot-repair.py [--dry-run] [--replan] [--set-flag|--clear-flag|--flag-state]
"""
import argparse
import datetime
import json
import os
import random
import subprocess
import sys
import urllib.error
import urllib.request

API = "http://127.0.0.1:3500"
# Gewichtung: neuere Videos deutlich haeufiger, aeltere bleiben waehlbar.
HALB_LEBENSDAYS = 3.0
KEILE = 1.2
# Flag-Datei: Studio setzt sie, wenn "Taeglich neu belegen" aktiv ist.
# /opt/kyt-seo/scripts liegt auf dem Host, nicht im Container - daher Host-Pfad.
FLAG_FILE = "/opt/kyt-seo/scripts/.daily-replan-enabled"
_TOKEN = None


def api_token():
    global _TOKEN
    if _TOKEN is None:
        out = subprocess.check_output(
            ["docker", "exec", "kyt-seo", "printenv", "STUDIO_API_TOKEN"], text=True
        )
        _TOKEN = out.strip()
    return _TOKEN


def api(path, method="GET", body=None):
    req = urllib.request.Request(API + path, method=method)
    req.add_header("Authorization", "Bearer " + api_token())
    req.add_header("Accept", "application/json")
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, data=data, timeout=25) as resp:
        raw = resp.read().decode("utf-8")
    return json.loads(raw) if raw.strip() else {}


def parse_dt(raw):
    if not raw:
        return None
    try:
        return datetime.datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
    except ValueError:
        return None


def flag_enabled():
    return os.path.exists(FLAG_FILE)


def set_flag(on):
    if on:
        with open(FLAG_FILE, "w", encoding="utf-8") as fh:
            fh.write(datetime.datetime.now().isoformat() + "\n")
        print(f"  Flag gesetzt: taegliches Neu-Belegen ist AN ({FLAG_FILE})")
    else:
        if os.path.exists(FLAG_FILE):
            os.remove(FLAG_FILE)
        print("  Flag entfernt: taegliches Neu-Belegen ist AUS")


def media_entries():
    """Alle Dateien der Mediathek als (mtime, name)."""
    files = api("/api/files")
    if isinstance(files, dict):
        files = files.get("files") or files.get("items") or []
    entries = []
    for f in files:
        if isinstance(f, dict):
            name = f.get("name") or f.get("filename")
            if name:
                entries.append((float(f.get("mtime") or 0), name))
    return entries


def pick_weighted(entries):
    """Gewichtet waehlen: neuere Videos haeufiger, aeltere bleiben moeglich."""
    if not entries:
        return None
    newest = max(m for m, _ in entries)
    weights = []
    for mtime, _name in entries:
        age_days = max(0.0, (newest - mtime) / 86400.0)
        weights.append(max((HALB_LEBENSDAYS / (age_days + 1.0)) ** KEILE, 1e-6))
    return random.choices(entries, weights=weights, k=1)[0][1]


def replan_job(job, available, used, dry):
    """Video-Slot loeschen und mit einer (gewichteten) Datei neu planen."""
    candidates = [e for e in available if e[1] not in used]
    if not candidates:
        candidates = list(available)
        used.clear()
    video = pick_weighted(candidates)
    if video:
        used.add(video)
    if dry:
        return video, None
    try:
        api(f"/api/stream/schedule/{job.get('id')}", method="DELETE")
    except urllib.error.HTTPError as exc:
        print(f"  WARN DEL {job.get('id')}: HTTP {exc.code}")
        return video, None
    payload = {"filename": video, "datetime": job.get("datetime"), "mode": "video"}
    try:
        resp = api("/api/stream/schedule", method="POST", body=payload)
        return video, resp.get("id")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:120]
        print(f"  WARN POST {job.get('datetime')}: HTTP {exc.code} {detail}")
        return video, None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--replan", action="store_true",
                    help="alle Video-Slots ab morgen neu belegen (statt nur kaputte)")
    ap.add_argument("--set-flag", action="store_true",
                    help="Studio-Option 'Taeglich neu belegen' einschalten")
    ap.add_argument("--clear-flag", action="store_true",
                    help="Studio-Option 'Taeglich neu belegen' ausschalten")
    ap.add_argument("--flag-state", action="store_true",
                    help="Flag-Status anzeigen")
    args = ap.parse_args()

    if args.set_flag:
        set_flag(True)
        return 0
    if args.clear_flag:
        set_flag(False)
        return 0
    if args.flag_state:
        print("  taegliches Neu-Belegen: " + ("AN" if flag_enabled() else "AUS"))
        return 0

    status = api("/api/stream/status")
    scheduled = status.get("scheduled") or []
    running = bool(status.get("running"))
    if running:
        print("  laufender Stream aktiv - kein Repair")
        return 0

    available = media_entries()
    if not available:
        print("  WARN Mediathek leer - kein Repair moeglich")
        return 0
    available_names = {name for _m, name in available}
    print(f"  Mediathek: {len(available)} Datei(en) verfuegbar")

    # Nur Slots ab morgen anfassen - heutige Slots bleiben unangetastet.
    tomorrow = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=1)
    tomorrow = tomorrow.replace(hour=0, minute=0, second=0, microsecond=0)

    video_jobs = []
    for entry in scheduled:
        if entry.get("mode", "video") != "video":
            continue
        if not entry.get("filename"):
            continue
        dt = parse_dt(entry.get("datetime"))
        if dt is None or dt < tomorrow:
            continue
        video_jobs.append((dt, entry))
    video_jobs.sort(key=lambda p: p[0])

    broken = [(dt, e) for dt, e in video_jobs if e.get("filename") not in available_names]

    do_replan = args.replan or flag_enabled()
    if do_replan:
        mode = "--replan" if args.replan else "Flag (Studio: Taeglich neu belegen)"
        print(f"  NEU BELEGEN aktiv ({mode}) - {len(video_jobs)} Video-Slot(s) ab morgen")
        used = set()
        changed = 0
        for dt, entry in video_jobs:
            old = entry.get("filename")
            video, new_id = replan_job(entry, available, used, args.dry_run)
            if old == video:
                print(f"    {dt:%Y-%m-%d %H:%M}Z  {old}  [unveraendert]")
                continue
            changed += 1
            print(f"    {dt:%Y-%m-%d %H:%M}Z  {old}  ->  {video}")
            if new_id:
                print(f"       neu geplant id={new_id}")
        print(f"fertig: {changed} Slot(s) neu belegt" + (" (dry-run)" if args.dry_run else ""))
        return 0

    if not broken:
        print("  alle Video-Slots zeigen auf existierende Dateien - nichts zu tun")
        print("  (taegliches Neu-Belegen ist AUS - ueber Studio-Option aktivierbar)")
        return 0

    print(f"  {len(broken)} kaputte(r) Slot(s) gefunden - repariere")
    for _dt, entry in broken:
        job_id = entry.get("id")
        filename = entry.get("filename")
        dt = entry.get("datetime")
        replacement = pick_weighted(available)
        if args.dry_run:
            print(f"[dry] FIX {dt} {filename} -> {replacement} id={job_id}")
            continue
        try:
            api(f"/api/stream/schedule/{job_id}", method="DELETE")
            print(f"  DEL kaputt {dt} {filename} id={job_id}")
        except urllib.error.HTTPError as exc:
            print(f"  WARN DEL {job_id}: HTTP {exc.code}")
            continue
        payload = {"filename": replacement, "datetime": dt, "mode": "video"}
        try:
            resp = api("/api/stream/schedule", method="POST", body=payload)
            print(f"  POST {dt} neu -> {replacement} id={resp.get('id')}")
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:120]
            print(f"  WARN POST {dt}: HTTP {exc.code} {detail}")

    print(f"fertig: {len(broken)} Slot(s) geprueft" + (" (dry-run)" if args.dry_run else ""))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        print(f"FEHLER: {exc}")
        sys.exit(1)
