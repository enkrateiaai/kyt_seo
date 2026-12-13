#!/usr/bin/env python3
"""
KYT Slot-Repair - repariert Studio-Slots, deren Videodatei nicht mehr existiert.

Hintergrund:
  Der Slot-Filler plant Video-Slots mit einem Dateinamen aus der Mediathek.
  Wird eine Datei spaeter durch die GDrive-Sync entfernt, zeigt der Slot weiter
  auf den alten Namen. Beim Ausloesen bricht ffmpeg mit Exit-Code 1 ab und der
  Stream faellt komplett aus (kein Publish in SRS).

Dieses Skript:
  1. Liest alle geplanten Slots.
  2. Prueft je Video-Slot, ob die Datei in der Mediathek (/api/files) existiert.
  3. Fehlt sie: Slot loeschen und mit einer existierenden Datei neu planen.

Idempotent: laeuft taeglich, aendert nur, was wirklich kaputt ist.

Aufruf: kyt-slot-repair.py [--dry-run]
"""
import argparse
import datetime
import json
import random
import subprocess
import sys
import urllib.error
import urllib.request

API = "http://127.0.0.1:3500"
# Gewichtung: neuere Videos deutlich haeufiger, aeltere bleiben waehlbar.
HALB_LEBENSDAYS = 3.0
KEILE = 1.2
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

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

    broken = []
    for entry in scheduled:
        mode = entry.get("mode", "video")
        if mode != "video":
            continue
        filename = entry.get("filename")
        if not filename:
            continue
        dt = parse_dt(entry.get("datetime"))
        if dt is None or dt < tomorrow:
            continue
        if filename not in available_names:
            broken.append(entry)

    if not broken:
        print("  alle Video-Slots zeigen auf existierende Dateien - nichts zu tun")
        return 0

    for entry in broken:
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
