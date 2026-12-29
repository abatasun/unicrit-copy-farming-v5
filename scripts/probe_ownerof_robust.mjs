// Probe v4 (robust): tiap tokenId dicoba di SEMUA RPC sampai jawaban definitif (3x per RPC).
import { createPublicClient, http, defineChain } from "viem";
import { readFileSync } from "fs";

const wal = JSON.parse(readFileSync("data/wallets.json", "utf8"));
const owner = wal.wallets.find((w) => w.id === wal.activeWalletId).address.toLowerCase();
const env = readFileSync(".env", "utf8");
const urls = env.split("\n").find((l) => l.startsWith("RPC_4663=")).slice(9).split(",").map((s) => s.trim()).filter(Boolean);
const chain = defineChain({ id: 4663, name: "Robinhood", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: urls } } });
const POSM = "0x58daec3116aae6d93017baaea7749052e8a04fa7";
const abi = [
  { name: "ownerOf", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] },
  { name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
];

async function ownerOfRobust(idStr) {
  for (const u of urls) {
    const c = createPublicClient({ chain, transport: http(u, { timeout: 15000 }) });
    for (let t = 0; t < 2; t++) {
      try {
        const o = String(await c.readContract({ address: POSM, abi, functionName: "ownerOf", args: [BigInt(idStr)] })).toLowerCase();
        return o === owner ? "HELD" : o === "0x0000000000000000000000000000000000000000" ? "ZERO" : `ELSE ${o.slice(0, 8)}`;
      } catch { /* next attempt */ }
    }
  }
  return "ALLFAIL";
}

const bot = JSON.parse(readFileSync("data/bot.json", "utf8"));
const open = bot.copy_farm.links.filter((l) => l.status === "open");
const closed = bot.copy_farm.links.filter((l) => l.status === "closed").slice(-5);
console.log("--- balanceOf tiap RPC (konsistensi) ---");
for (const u of urls.slice(0, 3)) {
  try {
    const c = createPublicClient({ chain, transport: http(u, { timeout: 15000 }) });
    const b = await c.readContract({ address: POSM, abi, functionName: "balanceOf", args: [wal.wallets.find((w) => w.id === wal.activeWalletId).address] });
    console.log(u.slice(8, 32), "→ v4 NFT held:", b.toString());
  } catch (e) { console.log(u.slice(8, 32), "→ ERR", String(e.message).split("\n")[0].slice(0, 40)); }
}
console.log("--- OPEN (robust, semua RPC) ---");
for (const l of open) for (const id of (l.ourTokenIds ?? []).map(String)) console.log(`#${id} -> ${await ownerOfRobust(id)}`);
console.log("--- CLOSED kontrol (robust) ---");
for (const l of closed) for (const id of (l.ourTokenIds ?? []).map(String).slice(0, 1)) console.log(`#${id} -> ${await ownerOfRobust(id)}`);
