# Ambil cookie Cloudflare `cf_clearance` dari browser (challenge dijawab otomatis),
# lalu tulis ke $LPAUTH. Dijalankan oleh scripts/lpagent-cookie-refresh.sh.
#
# Helper yang tersedia dari harness browser-use: goto_url, wait_for_load, js, cdp
import json
import os
import time

addr = os.environ.get("LPA_ADDRESS", "0x000000000000000000000000000000000000dEaD")
out = os.environ["LPAUTH"]

goto_url("https://app.lpagent.io/portfolio?address=%s&chain=ROBINHOOD" % addr)
try:
    wait_for_load()
except Exception:
    pass
time.sleep(3)

ck = {c["name"]: c["value"] for c in cdp("Network.getCookies", urls=["https://app.lpagent.io"])["cookies"]}
clr = ck.get("cf_clearance")
ua = js("navigator.userAgent")

if not clr:
    raise SystemExit("cf_clearance tidak ditemukan (challenge belum selesai?)")

json.dump(
    {
        "cf_clearance": clr,
        "user_agent": ua,
        "address": addr,
        "updatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    },
    open(out, "w"),
)
print("ok clr_len=%d" % len(clr))
