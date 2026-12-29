// readBatch.ts — cache baca per-batch untuk prefetch Multicall3.
// Tujuan: 12 posisi v4 = ~4 panggilan RPC (bukan ~60 round-trip).
// Matematika TIDAK diubah: hanya read yang sudah di-prefetch dilayani dari memori.
export type ReadSpec = {
  address: `0x${string}`;
  abi: readonly unknown[];
  functionName: string;
  args: readonly unknown[];
};

export type CacheEntry = { ok: true; value: unknown } | { ok: false; err: unknown };

let cache: Map<string, CacheEntry> | null = null;

const enc = (v: unknown): string => {
  if (typeof v === 'bigint') return `${v.toString()}n`;
  return JSON.stringify(v) ?? '?';
};

export function readKey(spec: ReadSpec): string {
  return `${spec.address.toLowerCase()}:${spec.functionName}:${spec.args.map(enc).join(',')}`;
}

/** Aktifkan/nonaktifkan cache (null = mati). Kembalikan nilai lama untuk restore. */
export function setReadCache(next: Map<string, CacheEntry> | null): Map<string, CacheEntry> | null {
  const prev = cache;
  cache = next;
  return prev;
}

/** readContract yang sadar-batch: hit cache dulu, kalau tidak ada baru RPC asli. */
export async function batchAwareRead<T>(
  client: { readContract: (a: never) => Promise<unknown> },
  spec: ReadSpec,
): Promise<T> {
  const hit = cache?.get(readKey(spec));
  if (hit) {
    if (hit.ok) return hit.value as T;
    throw hit.err;
  }
  return (await client.readContract(spec as never)) as T;
}

/** Helper: hasil multicall -> CacheEntry (sukses/gagal dipertahankan persis). */
export function entryFromMulticall<T>(r: { status: string; result?: unknown; error?: unknown }): CacheEntry {
  if (r.status === 'success') return { ok: true, value: r.result };
  return { ok: false, err: r.error };
}
