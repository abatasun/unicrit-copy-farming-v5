#!/usr/bin/env python3
"""Cleanup stale-open links (2026-10-24): tandai 14 link open yang NFT-nya sudah
GONE on-chain (ownerOf revert di 3 RPC; kontrol: link closed juga revert = burn).
Jalan HANYA saat container unicrit-bot mati. Idempoten: skip link non-open."""
import json, time, os

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BOT = os.path.join(ROOT, "data", "bot.json")
LOG = os.path.join(ROOT, "data", "copy-farm-log.jsonl")

GONE = {"3713290","3713291","3713295","3713775","3713778","3713780","3894409",
        "3899597","3913067","3913116","3913187","3913245","3918432","3918527"}
WHY = ("OUT — ours already burned on-chain (stale-open cleanup 24/10: ownerOf revert "
       "konsisten di 3 RPC; close=burn terbukti dari kontrol link closed; state tak "
       "pernah ikut karena NFT diburn di luar bot)")

bot = json.load(open(BOT, encoding="utf-8"))
links = bot["copy_farm"]["links"]
now = int(time.time() * 1000)
patched, events = [], []
for l in links:
    if l.get("status") != "open":
        continue
    ours = [str(t) for t in (l.get("ourTokenIds") or [])]
    if not any(t in GONE for t in ours):
        continue
    l["status"] = "closed"
    l["closedAt"] = now
    l["closeAttempts"] = 0
    l.pop("closeError", None)
    l.pop("lastCloseAttemptAt", None)
    l["why"] = WHY
    patched.append(l["id"] if "id" in l else ours[0])
    events.append({
        "ts": now, "iso": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()),
        "kind": "closed", "target": l.get("target"), "key": l.get("key"),
        "chainId": l.get("chainId", 4663), "protocol": l.get("protocol"),
        "dex": l.get("dex"), "targetTokenId": (l.get("targetTokenIds") or [None])[0],
        "ourTokenIds": l.get("ourTokenIds"), "pool": l.get("pool"),
        "side": l.get("side"), "widthPercent": l.get("widthPercent"),
        "targetPct": l.get("targetPct"), "why": WHY,
        "gmgn": l.get("gmgn"),
    })

tmp = BOT + ".tmp_cleanup"
json.dump(bot, open(tmp, "w", encoding="utf-8"), ensure_ascii=False)
os.replace(tmp, BOT)
with open(LOG, "a", encoding="utf-8") as f:
    for e in events:
        f.write(json.dumps(e, ensure_ascii=False) + "\n")

open_after = [l for l in links if l.get("status") == "open"]
print(f"link ditandai closed: {len(patched)}")
print(f"link open tersisa: {len(open_after)}")
for l in open_after:
    print("  sisa open:", l.get("ourTokenIds"), "pool", (l.get("pool") or "")[:12], "target", (l.get("target") or "")[:12])
# validasi log masih per-line JSON
bad = 0
for line in open(LOG, encoding="utf-8", errors="replace"):
    try: json.loads(line)
    except Exception: bad += 1
print(f"baris log tak-valid: {bad}")
