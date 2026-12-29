#!/usr/bin/env python3
"""Aktivasi fee-TP lane (scop HANYA posisi copy-farm), urutan WAJIB stop→edit→start.

Yang diubah di data/bot.json (container STOPPED — cache memori bot menimpa edit eksternal):
  1. prefs[778031070].tpSlEnabled = true        → watcher jalan (fee-TP + TP/SL harga)
  2. prefs[778031070].slAlertOnly = true        → SL harga -20% CUMA peringatan (sikap operator 10/10);
                                                   mencegah posisi lama -27% dipaksa-tutup saat toggle nyala
  3. enroll tp_sl_enabled=true untuk posisi open yang ada di copy_farm.links (open/close_failed)
     dengan tp/sl dari env CF_TPSL_* (10/20). Posisi manual TIDAK disentuh.
Pakai: python scripts/activate-fee-tp.py --check | (tanpa arg = tulis) | --undo
"""
import json, shutil, subprocess, sys, os, io
from datetime import datetime
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')

UID = "778031070"
TP, SL = 10, 20  # sama dengan CF_TPSL_TP_PERCENT/SL docker-compose

def load_container_json(path):
    out = subprocess.run(["docker", "exec", "unicrit-bot", "sh", "-c",
        f'node -e "process.stdout.write(require(\'fs\').readFileSync(\'{path}\',\'utf8\'))"'],
        capture_output=True)
    return json.loads(out.stdout.decode('utf-8', errors='replace'))

check = "--check" in sys.argv
undo = "--undo" in sys.argv
DATA = "/app/data/bot.json"
d = load_container_json(DATA)

prefs = (d.get("prefs") or {}).get(UID) or {}
print("pra : prefs =", json.dumps({k: prefs.get(k) for k in ("tpSlEnabled", "tpPercent", "slPercent", "slAlertOnly")}))

cf = d.get("copy_farm") or {}
link_ids = []
for l in (cf.get("links") or []):
    if l.get("status") in ("open", "close_failed"):
        link_ids += [str(x) for x in (l.get("ourTokenIds") or [])]
link_ids = sorted(set(link_ids))
open_pos = {p["token_id"]: p for p in d.get("positions", []) if p.get("status") == "open"}
targets = [i for i in link_ids if i in open_pos]
already = [i for i in targets if open_pos[i].get("tp_sl_enabled")]
print(f"link copy-farm open/close_failed = {len(set(link_ids))} id · ada di positions open = {len(targets)} · sudah enrolled = {len(already)}")

if undo:
    print("mode undo: pulihkan dari backup terbaru (manual via backup file)")
    sys.exit(0)

changes = {"prefs": 0, "enroll": []}
if not prefs.get("tpSlEnabled"):
    changes["prefs"] += 1
if not prefs.get("slAlertOnly"):
    changes["prefs"] += 1
for i in targets:
    if not open_pos[i].get("tp_sl_enabled"):
        changes["enroll"].append(i)

print(f"rencana: prefs ubah {changes['prefs']} field · enroll {len(changes['enroll'])} posisi copy-farm {changes['enroll'][:6]}{'...' if len(changes['enroll'])>6 else ''}")
if check:
    print("(--check: tidak menulis)"); sys.exit(0)

# backup dulu
ts = datetime.now().strftime("%Y%m%d_%H%M")
bak_local = rf"D:/bots/_konsol_20261010/manual_behavior/bot.json.bak_feetp_{ts}"
out = subprocess.run(["docker", "exec", "unicrit-bot", "sh", "-c",
    f'node -e "process.stdout.write(require(\'fs\').readFileSync(\'{DATA}\',\'utf8\'))"'], capture_output=True)
open(bak_local, "wb").write(out.stdout)
print(f"backup lokal: {bak_local} ({len(out.stdout)} bytes)")

# tulis via node di container (satu proses, langsung)
script = """
const fs = require('fs');
const P = '%DATA%';
const d = JSON.parse(fs.readFileSync(P, 'utf8'));
const UID = '%UID%'; const TP = %TP%; const SL = %SL%;
d.prefs[UID] = { ...(d.prefs[UID] || {}), tpSlEnabled: true, slAlertOnly: true };
const ids = %IDS%;
let n = 0;
for (const p of d.positions || []) {
  if (p.status === 'open' && ids.includes(String(p.token_id))) {
    p.tp_sl_enabled = true;
    p.tp_percent = p.tp_percent ?? TP;
    p.sl_percent = p.sl_percent ?? SL;
    n++;
  }
}
fs.writeFileSync(P, JSON.stringify(d));
console.log('written: prefs on, enrolled', n);
""" .replace("%DATA%", DATA).replace("%UID%", UID).replace("%TP%", str(TP)).replace("%SL%", str(SL)).replace("%IDS%", json.dumps(changes["enroll"]))

open(rf"D:/bots/_konsol_20261010/manual_behavior/_write_feetp.js", "w", encoding="utf-8").write(script)
print("STOP container dulu...")
subprocess.run(["docker", "stop", "-t", "20", "unicrit-bot"], check=True)
st = subprocess.run(["docker", "inspect", "-f", "{{.State.Status}}", "unicrit-bot"], capture_output=True, text=True).stdout.strip()
assert st == "exited", f"container status = {st}, ABORT"
print("container exited — menulis...")
with open(rf"D:/bots/_konsol_20261010/manual_behavior/_write_feetp.js", "rb") as f:
    subprocess.run(["docker", "exec", "-i", "unicrit-bot", "sh", "-c", "cat > /tmp/_w.js"], stdin=f, check=True)
r = subprocess.run(["docker", "exec", "unicrit-bot", "node", "/tmp/_w.js"], capture_output=True, text=True)
print(r.stdout.strip() or r.stderr.strip()[-300:])
print("START container...")
subprocess.run(["docker", "start", "unicrit-bot"], check=True)
print("SELESAI — verifikasi log fee-TP berikutnya")
