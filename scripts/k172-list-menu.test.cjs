// K172 — wiring test menu /list: cap 15 -> 50 + budget tombol Telegram.
// host      : node scripts/k172-list-menu.test.cjs dist/bot/bot.js
// container : cat scripts/k172-list-menu.test.cjs | docker exec -i unicrit-bot node
const { readFileSync } = require("node:fs");
const p = process.argv[2] || "/app/dist/bot/bot.js";
const src = readFileSync(p, "utf-8");
let pass = 0;
const total = 5;
const ok = (name, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); if (cond) pass++; };

ok("LIST_MENU_MAX didefinisikan (cap baru)",
  (src.match(/LIST_MENU_MAX = 50/g) || []).length === 1);
ok("slice lama .slice(0, 15) di menu /list sudah hilang",
  !src.includes("for (const g of groups.slice(0, 15))"));
ok("budget tombol Telegram ada (TG_BUTTON_LIMIT)",
  (src.match(/TG_BUTTON_LIMIT = 100/g) || []).length === 1);
ok("budget loop menghitung est per grup",
  src.includes("kbButtons + est > TG_BUTTON_LIMIT") &&
  src.includes("kbButtons += est"));
ok("footer overflow '+N posisi lagi' ada",
  src.includes("posisi lagi — pakai /close <id>"));

console.log(`\nPASS ${pass}/${total}`);
if (pass !== total) process.exit(1);
