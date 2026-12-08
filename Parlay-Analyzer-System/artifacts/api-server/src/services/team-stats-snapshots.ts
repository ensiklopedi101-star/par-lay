/**
 * Penulis & pembaca snapshot statistik tim mingguan.
 *
 * Penulis berjalan mingguan (cron `action=team-stats-snapshot`, atau
 * langkah harian yang melewati dirinya sendiri bila pekan berjalan
 * sudah punya snapshot). Ia menyalin `team_season_stats` apa adanya —
 * tidak menghitung ulang, tidak mengubah angka. Statistik historis
 * sebelum fitur ini ada diisi skrip backfill deterministik dari skor
 * fixtures (source='derived_backfill'), ditandai jelas agar tidak
 * tertukar dengan salinan FootyStats.
 *
 * Pembaca point-in-time (`loadTeamStatsAsOf`) adalah kontrak untuk
 * backtest/kalibrasi: tidak pernah mengembalikan snapshot yang lebih
 * baru dari waktu analisis. Jalur analisis live SENGAJA tetap membaca
 * `team_season_stats` terkini — snapshot bukan sumber live, melainkan
 * alat bukti historis.
 */

import { supabase as defaultSupabase } from "../lib/supabase-client";
import { logger } from "../lib/logger";
import {
  buildSnapshotRows,
  isoWeekKey,
  pickLatestSnapshotsPerTeam,
  STATS_BLOCK_COLUMNS,
  type TeamSeasonStatsRow,
  type TeamStatsSnapshotRow,
} from "../lib/team-stats-snapshot";

type SupabaseLike = typeof defaultSupabase;

const PAGE = 500;

export interface CaptureSnapshotsResult {
  weekKey: string;
  captured: number;
  skipped: boolean;
  reason?: string;
}

async function readAllCurrentStats(supabase: SupabaseLike): Promise<TeamSeasonStatsRow[]> {
  const rows: TeamSeasonStatsRow[] = [];
  const columns = `league_slug, season, team_name, team_key, updated_at, ${STATS_BLOCK_COLUMNS.join(", ")}`;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("team_season_stats")
      .select(columns)
      .order("league_slug", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`Gagal membaca team_season_stats: ${error.message}`);
    const page = (data ?? []) as unknown as TeamSeasonStatsRow[];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return rows;
}

export async function captureWeeklyTeamStatsSnapshots(
  options: { supabase?: SupabaseLike; now?: Date; force?: boolean } = {},
): Promise<CaptureSnapshotsResult> {
  const supabase = options.supabase ?? defaultSupabase;
  const now = options.now ?? new Date();
  const weekKey = isoWeekKey(now);
  if (!supabase) return { weekKey, captured: 0, skipped: true, reason: "Supabase tidak terkonfigurasi" };

  if (!options.force) {
    const { count, error } = await supabase
      .from("team_stats_snapshots")
      .select("id", { count: "exact", head: true })
      .eq("week_key", weekKey);
    if (error) throw new Error(`Gagal memeriksa snapshot pekan ini: ${error.message}`);
    if ((count ?? 0) > 0) {
      return { weekKey, captured: 0, skipped: true, reason: `Snapshot ${weekKey} sudah ada (${count} baris)` };
    }
  }

  const current = await readAllCurrentStats(supabase);
  const snapshots = buildSnapshotRows(current, now, "weekly_capture");
  for (let i = 0; i < snapshots.length; i += PAGE) {
    const chunk = snapshots.slice(i, i + PAGE);
    const { error } = await supabase
      .from("team_stats_snapshots")
      .upsert(chunk, { onConflict: "league_slug,season,team_key,week_key" });
    if (error) throw new Error(`Gagal menulis snapshot statistik: ${error.message}`);
  }
  logger.info({ weekKey, captured: snapshots.length }, "[STATS-SNAPSHOT] Snapshot mingguan tersimpan");
  return { weekKey, captured: snapshots.length, skipped: false };
}

/**
 * Statistik tiap tim sebagaimana diketahui pada `asOf` (snapshot
 * terakhir ≤ asOf). Mengembalikan peta league|season|team_key → baris.
 */
export async function loadTeamStatsAsOf(
  options: { supabase?: SupabaseLike; asOf: Date; leagueSlug?: string; season?: string },
): Promise<Map<string, TeamStatsSnapshotRow>> {
  const supabase = options.supabase ?? defaultSupabase;
  if (!supabase) return new Map();
  const columns = `league_slug, season, team_name, team_key, week_key, snapshot_at, source, ${STATS_BLOCK_COLUMNS.join(", ")}`;
  const rows: TeamStatsSnapshotRow[] = [];
  for (let from = 0; ; from += PAGE) {
    let query = supabase
      .from("team_stats_snapshots")
      .select(columns)
      .lte("snapshot_at", options.asOf.toISOString())
      .order("snapshot_at", { ascending: false })
      .range(from, from + PAGE - 1);
    if (options.leagueSlug) query = query.eq("league_slug", options.leagueSlug);
    if (options.season) query = query.eq("season", options.season);
    const { data, error } = await query;
    if (error) throw new Error(`Gagal membaca snapshot statistik: ${error.message}`);
    const page = (data ?? []) as unknown as TeamStatsSnapshotRow[];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return pickLatestSnapshotsPerTeam(rows, options.asOf);
}
