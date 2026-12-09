/**
 * Ringkasan kesehatan statistik tim per musim/liga.
 *
 * Kenapa status "incomplete" ada (kasus produksi 8 Des 2026): Serie A
 * musim 2026-27 punya 20 baris tim yang diperbarui hari yang sama,
 * tetapi 0 yang lolos uji kelengkapan blok — status lama melompat
 * langsung ke "missing", dan dashboard menulis "belum ada" untuk data
 * yang sebenarnya ADA tapi belum lengkap. Tiga keadaan itu berbeda
 * dan tindakan perbaikannya berbeda:
 *   missing    — tidak ada baris sama sekali: ingest belum pernah jalan.
 *   incomplete — baris ada, tetapi blok wajib belum lengkap: ingest
 *                parsial; yang kurang disebut lewat missingBlocks.
 *   stale      — lengkap, tetapi lebih tua dari ambang kesegaran.
 *   current    — lengkap dan segar.
 */
export type LeagueHealthStatus = "missing" | "incomplete" | "stale" | "current";

export function seasonHealthStatus(input: {
  rows: number;
  complete: number;
  latestUpdatedAt: string | null;
  staleCutoffMs: number;
}): LeagueHealthStatus {
  if (input.rows === 0 || input.complete === 0) {
    return input.rows === 0 ? "missing" : "incomplete";
  }
  return input.latestUpdatedAt && new Date(input.latestUpdatedAt).getTime() >= input.staleCutoffMs
    ? "current"
    : "stale";
}

/** Blok wajib yang paling sering hilang, dari daftar missingKeys per baris. */
export function summarizeMissingBlocks(
  missingKeysPerRow: Array<readonly string[]>,
): Array<{ key: string; teams: number }> {
  const counts = new Map<string, number>();
  for (const keys of missingKeysPerRow) {
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, teams]) => ({ key, teams }))
    .sort((a, b) => b.teams - a.teams || a.key.localeCompare(b.key));
}
