/**
 * Snapshot statistik tim mingguan (point-in-time).
 *
 * Masalah yang diselesaikan: `team_season_stats` hanya menyimpan satu
 * baris per tim/musim yang ditimpa terus-menerus. Setiap backtest atau
 * evaluasi ulang karena itu membaca statistik VERSI HARI INI untuk
 * pertandingan masa lalu — kontaminasi look-ahead yang sama kelasnya
 * dengan tiket tercemar 23 Nov 2026. Snapshot append-only per pekan
 * memungkinkan pertanyaan "statistik sebagaimana diketahui pada
 * tanggal X", yang merupakan syarat angka kalibrasi (Fase C) yang bisa
 * dipertahankan.
 *
 * Modul ini murni: penentuan kunci pekan, pemilihan snapshot terakhir
 * sebelum suatu waktu, dan penilaian kesegaran. Penulisan DB ada di
 * `services/team-stats-snapshots.ts`; statistik historis di-backfill
 * deterministik dari skor fixtures oleh
 * `scripts/backfill-team-stats-snapshots.ts`.
 */

export const STATS_BLOCK_COLUMNS = [
  "stats_xg",
  "stats_fts",
  "stats_btts",
  "stats_goals_conceded",
  "stats_goals_scored",
  "stats_shots",
  "stats_over_25",
  "stats_over_35",
  "stats_under",
  "stats_team_form",
  "stats_ht",
] as const;

/** Snapshot yang lebih tua dari ini tidak boleh dipakai analisis baru. */
export const MAX_SNAPSHOT_AGE_DAYS = 10;

export interface TeamSeasonStatsRow {
  league_slug: string;
  season: string;
  team_name: string;
  team_key?: string | null;
  [column: string]: unknown;
}

export interface TeamStatsSnapshotRow extends TeamSeasonStatsRow {
  week_key: string;
  snapshot_at: string;
  source: string;
}

/** Kunci pekan ISO 8601, mis. "2026-W48" (pekan dimulai Senin, UTC). */
export function isoWeekKey(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  /* Kamis pada pekan yang sama menentukan tahun ISO. */
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** Senin 00:00 UTC pada pekan yang mengandung `date`. */
export function isoWeekStart(date: Date): Date {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() - (day - 1));
  return d;
}

export function teamKeyOf(row: TeamSeasonStatsRow): string {
  const key = typeof row.team_key === "string" ? row.team_key.trim().toLowerCase() : "";
  return key || row.team_name.trim().toLowerCase();
}

/**
 * Bentuk baris snapshot dari baris statistik terkini. Hanya 11 blok
 * statistik resmi yang disalin — kolom lain tidak ikut agar snapshot
 * tetap sebanding antar-pekan walau skema sumber berkembang.
 */
export function buildSnapshotRows(
  rows: TeamSeasonStatsRow[],
  now: Date,
  source: string,
): TeamStatsSnapshotRow[] {
  const weekKey = isoWeekKey(now);
  const snapshotAt = now.toISOString();
  /* `team_season_stats` boleh memuat lebih dari satu baris per
   * (liga, musim, team_key) — varian nama yang berbagi team_key.
   * Payload upsert dengan kunci konflik ganda ditolak Postgres
   * ("cannot affect row a second time") dan menggagalkan SELURUH
   * penangkapan; inilah yang membuat tabel snapshot kosong sampai
   * 8 Des 2026. Dedupe di sini: baris dengan updated_at terbaru
   * menang (tanpa updated_at, yang pertama dipertahankan). */
  const deduped = new Map<string, TeamSeasonStatsRow>();
  for (const row of rows) {
    const key = `${row.league_slug}|${row.season}|${teamKeyOf(row)}`;
    const prev = deduped.get(key);
    if (!prev) {
      deduped.set(key, row);
      continue;
    }
    const prevAt = typeof prev["updated_at"] === "string" ? prev["updated_at"] : "";
    const nextAt = typeof row["updated_at"] === "string" ? row["updated_at"] : "";
    if (nextAt > prevAt) deduped.set(key, row);
  }
  return [...deduped.values()].map((row) => {
    const snapshot: TeamStatsSnapshotRow = {
      league_slug: row.league_slug,
      season: row.season,
      team_name: row.team_name,
      team_key: teamKeyOf(row),
      week_key: weekKey,
      snapshot_at: snapshotAt,
      source,
    };
    for (const column of STATS_BLOCK_COLUMNS) {
      snapshot[column] = row[column] ?? null;
    }
    return snapshot;
  });
}

/**
 * Untuk setiap tim: snapshot terakhir dengan snapshot_at ≤ asOf.
 * Baris yang lebih baru dari asOf TIDAK PERNAH dikembalikan — inilah
 * pagar point-in-time-nya. Kunci tim: league|season|team_key.
 */
export function pickLatestSnapshotsPerTeam<T extends TeamStatsSnapshotRow>(
  rows: T[],
  asOf: Date,
): Map<string, T> {
  const asOfMs = asOf.getTime();
  const latest = new Map<string, T>();
  for (const row of rows) {
    const at = new Date(row.snapshot_at).getTime();
    if (!Number.isFinite(at) || at > asOfMs) continue;
    const key = `${row.league_slug}|${row.season}|${teamKeyOf(row)}`;
    const current = latest.get(key);
    if (!current || new Date(current.snapshot_at).getTime() < at) latest.set(key, row);
  }
  return latest;
}

export function snapshotAgeDays(snapshotAt: string, asOf: Date): number | null {
  const at = new Date(snapshotAt).getTime();
  if (!Number.isFinite(at)) return null;
  return Math.floor((asOf.getTime() - at) / 86_400_000);
}

/** Snapshot cukup segar untuk dipakai analisis pada `asOf`? */
export function isSnapshotFresh(snapshotAt: string, asOf: Date): boolean {
  const age = snapshotAgeDays(snapshotAt, asOf);
  return age != null && age >= 0 && age <= MAX_SNAPSHOT_AGE_DAYS;
}

export interface StatsProvenance {
  source: "snapshot" | "current_fallback";
  snapshotRows: number;
  currentRows: number;
  /** Alasan fallback, bila snapshot tidak dipakai. */
  reason?: string;
}

/**
 * Keputusan pembaca backtest/kalibrasi: pakai snapshot point-in-time
 * hanya bila cakupannya meyakinkan (≥50 tim DAN ≥80% dari baris terkini
 * pada cakupan yang sama) — snapshot separuh tidak boleh diam-diam
 * mengganti prior satu liga. Bila tidak, jatuh ke tabel terkini dan
 * alasannya WAJIB dilaporkan ke pemanggil agar angka yang dihasilkan
 * tidak mengaku point-in-time padahal bukan.
 */
export function choosePointInTimeStats<T>(
  snapshotRows: T[],
  currentRows: T[],
): { rows: T[]; provenance: StatsProvenance } {
  const base = { snapshotRows: snapshotRows.length, currentRows: currentRows.length };
  if (snapshotRows.length >= 50 && (currentRows.length === 0 || snapshotRows.length >= Math.ceil(currentRows.length * 0.8))) {
    return { rows: snapshotRows, provenance: { source: "snapshot", ...base } };
  }
  const reason = snapshotRows.length === 0
    ? "belum ada snapshot point-in-time untuk musim/cakupan ini"
    : `cakupan snapshot belum cukup (${snapshotRows.length} vs ${currentRows.length} baris terkini)`;
  return { rows: currentRows, provenance: { source: "current_fallback", ...base, reason } };
}
