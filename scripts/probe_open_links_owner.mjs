// Probe v3: enumerasi NFT LP yang benar2 dipegang wallet (v4 POSM + v3 NPM), lalu cross-check 15 link open.
import { createPublicClient, http, defineChain } from "viem";
import { readFileSync } from "fs";

const wal = JSON.parse(readFileSync("data/wallets.json", "utf8"));
const owner = wal.wallets.find((w) => w.id === wal.activeWalletId).address;
const env = readFileSync(".env", "utf8");
const urls = env.split("\n").find((l) => l.startsWith("RPC_4663=")).slice(9).split(",").map((s) => s.trim()).filter(Boolean);
const chain = defineChain({ id: 4663, name: "Robinhood", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: urls } } });
const client = createPublicClient({ chain, transport: http(urls[0], { timeout: 20000 }) });

const NPM = "0x73991a25c818bf1f1128deaab1492d45638de0d3";
const POSM = "0x58daec3116aae6d93017baaea7749052e8a04fa7";
const abi = [
  { name: "balanceOf", type: "function", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { name: "tokenOfOwnerByIndex", type: "function", stateMutability: "view", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "uint256" }] },
];

async function enumerate(addr, label) {
  const bal = await client.readContract({ address: addr, abi, functionName: "balanceOf", args: [owner] });
  const n = Number(bal);
  console.log(`${label} balanceOf(owner) = ${n}`);
  const ids = [];
  for (let i = 0; i < Math.min(n, 60); i++) {
    try {
      const id = await client.readContract({ address: addr, abi, functionName: "tokenOfOwnerByIndex", args: [owner, BigInt(i)] });
      ids.push(id.toString());
    } catch (e) {
      console.log(`  idx ${i} ERR ${String(e.message).split("\n")[0].slice(0, 60)}`);
      break;
    }
  }
  return { n, ids };
}

const v4 = await enumerate(POSM, "v4 POSM");
const v3 = await enumerate(NPM, "v3 NPM");
console.log("v4 ids:", v4.ids.join(",") || "(kosong)");
console.log("v3 ids:", v3.ids.join(",") || "(kosong)");

const bot = JSON.parse(readFileSync("data/bot.json", "utf8"));
const links = bot.copy_farm.links.filter((l) => l.status === "open");
const heldSet = new Set([...v4.ids, ...v3.ids]);
let still = 0;
console.log("\n--- cross-check link open vs NFT dipegang ---");
for (const l of links) {
  for (const id of (l.ourTokenIds ?? []).map(String)) {
    const ok = heldSet.has(id);
    if (ok) still++;
    console.log(`${ok ? "HELD " : "GONE "} #${id} pool ${(l.pool ?? "").slice(0, 10)}…`);
  }
}
console.log(`\nRingkasan: ${still}/${links.length} link open NFT-nya masih dipegang wallet`);
