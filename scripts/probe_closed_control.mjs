// Kontrol: bandingkan ownerOf tokenId dari link CLOSED di state vs link OPEN.
// Jika closed ikut revert → close = burn → open yang revert = sudah closed di chain (stale-open).
import { createPublicClient, http, defineChain } from "viem";
import { readFileSync } from "fs";

const wal = JSON.parse(readFileSync("data/wallets.json", "utf8"));
const owner = wal.wallets.find((w) => w.id === wal.activeWalletId).address;
const env = readFileSync(".env", "utf8");
const urls = env.split("\n").find((l) => l.startsWith("RPC_4663=")).slice(9).split(",").map((s) => s.trim()).filter(Boolean);
const chain = defineChain({ id: 4663, name: "Robinhood", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: urls } } });
const client = createPublicClient({ chain, transport: http(urls[0], { timeout: 20000 }) });
const POSM = "0x58daec3116aae6d93017baaea7749052e8a04fa7";
const abi = [{ name: "ownerOf", type: "function", stateMutability: "view", inputs: [{ type: "uint256" }], outputs: [{ type: "address" }] }];

const bot = JSON.parse(readFileSync("data/bot.json", "utf8"));
const links = bot.copy_farm.links;
const closed = links.filter((l) => l.status === "closed").slice(-8); // 8 closed terbaru
const open = links.filter((l) => l.status === "open");

async function ownerOfStr(id) {
  try {
    const o = await client.readContract({ address: POSM, abi, functionName: "ownerOf", args: [BigInt(id)] });
    const oa = String(o).toLowerCase();
    return oa === owner.toLowerCase() ? "HELD" : oa === "0x0000000000000000000000000000000000000000" ? "ZERO" : "ELSEWHERE";
  } catch (e) {
    return "REVERT";
  }
}

console.log("--- 8 link CLOSED terbaru (kontrol) ---");
for (const l of closed) {
  for (const id of (l.ourTokenIds ?? []).map(String).slice(0, 2)) {
    console.log(`#${id} -> ${await ownerOfStr(id)}`);
  }
}
console.log("--- 15 link OPEN ---");
for (const l of open) {
  for (const id of (l.ourTokenIds ?? []).map(String)) {
    console.log(`#${id} -> ${await ownerOfStr(id)}`);
  }
}
