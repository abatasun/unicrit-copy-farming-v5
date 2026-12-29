// Debug cepat convictionScore — jalankan: ./node_modules/.bin/tsx scripts/_debug_conv.mts
import { convictionScore } from "../src/bot/copyRivalGate.js";

console.log("sec fail:", convictionScore({ candidatesInCycle: 3, securityOk: false, feeTvl24hPct: 2, liquidityUsd: 500_000 }));
console.log("data kosong:", convictionScore({ candidatesInCycle: 2, securityOk: true, feeTvl24hPct: null, liquidityUsd: null }));
