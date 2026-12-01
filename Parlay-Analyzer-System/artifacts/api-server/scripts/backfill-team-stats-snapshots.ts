/**
 * Backfill snapshot statistik tim mingguan untuk masa sebelum fitur
 * snapshot ada (29 Nov 2026), dihitung deterministik dari skor akhir
 * `fixtures` milik sistem sendiri — pola yang sama dengan
 * derive-missing-team-stats.ts.
 *
 * Untuk setiap pekan ISO sejak awal musim: statistik tiap tim adalah
 * agregat musim-berjalan dari pertandingan yang sudah selesai SEBELUM
 * pekan itu berakhir. `stats_xg` adalah proxy yang disusutkan ke
 * rata-rata liga (bukan xG sungguhan) dan seluruh baris ditandai
 * source='derived_backfill' agar tidak pernah tertukar dengan salinan
 * FootyStats dari jalur capture mingguan (source='weekly_capture').
 *
 * Penulisan HTTP langsung ke PostgREST. Butuh SUPABASE_URL +
 * SUPABASE_SERVICE_ROLE_KEY.
 *
 * Pakai: npx tsx scripts/backfill-team-stats-snapshots.ts \
 *   --league-slug england-premier-league --season 2026-27 \
 *   --from 2026-08-01 [--dry-run]
 */
import {
  buildDerivedTeamStats,
  leagueGoalsAgainstAverage,
  type TeamMatchPerspective,
} from "../src/lib/derived-team-stats";
import { canonicalTeamName } from "../src/lib/team-name-cleaner";
import { isoWeekKey, isoWeekStart } from "../src/lib/team-stats-snapshot";

function argValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? (process.argv[idx + 1] ?? null) : null;
}

interface RestConfig { baseUrl: string; serviceKey: string }

async function restGet<T>(cfg: RestConfig, path: string): Promise<T[]> {
  const response = await fetch(`${cfg.baseUrl}/rest/v1/${path}`, {
    headers: { apikey: cfg.serviceKey, Authorization: `Bearer ${cfg.serviceKey}` },
  });
  if (!response.ok) throw new Error(`GET ${path} gagal: HTTP ${response.status}`);
  return (await response.json()) as T[];
}

async function restUpsert(cfg: RestConfig, rows: Record<string, unknown>[]): Promise<void> {
  const response = await fetch(
    `${cfg.baseUrl}/rest/v1/team_stats_snapshots?on_conflict=league_slug,season,team_key,week_key`,
    {
      method: "POST",
      headers: {
        apikey: cfg.serviceKey,
        Authorization: `Bearer ${cfg.serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify(rows),
    },
  );
  if (!response.ok) throw new Error(`Upsert snapshot gagal: HTTP ${response.status} ${await response.text()}`);
}

interface FixtureRow {
  home_team_name: string;
  away_team_name: string;
  home_goals: number;
  away_goals: number;
  fixture_date: string;
}

function perspectives(
  matches: FixtureRow[],
  team: string,
): TeamMatchPerspective[] {
  return matches
    .filter((m) => m.home_team_name === team || m.away_team_name === team)
    .sort((a, b) => a.fixture_date.localeCompare(b.fixture_date))
    .map((m) => {
      const isHome = m.home_team_name === team;
      const gf = isHome ? m.home_goals : m.away_goals;
      const ga = isHome ? m.away_goals : m.home_goals;
      return {
        gf, ga,
        venue: isHome ? ("H" as const) : ("A" as const),
        result: gf > ga ? ("W" as const) : gf === ga ? ("D" as const) : ("L" as const),
      };
    });
}

async function main(): Promise<void> {
  const leagueSlug = argValue("--league-slug");
  const season = argValue("--season");
  const fromArg = argValue("--from");
  const dryRun = process.argv.includes("--dry-run");
  if (!leagueSlug || !season || !fromArg) {
    throw new Error("Argumen wajib: --league-slug --season --from (YYYY-MM-DD)");
  }
  const baseUrl = process.env["SUPABASE_URL"];
  const serviceKey = process.env["SUPABASE_SERVICE_ROLE_KEY"];
  if (!baseUrl || !serviceKey) throw new Error("SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY wajib di-set");
  const cfg: RestConfig = { baseUrl: baseUrl.replace(/\/$/, ""), serviceKey };

  const fixtures = await restGet<FixtureRow>(
    cfg,
    `fixtures?league_name=eq.${encodeURIComponent(leagueSlug)}&home_goals=not.is.null&select=home_team_name,away_team_name,home_goals,away_goals,fixture_date&order=fixture_date.asc&limit=5000`,
  );
  if (fixtures.length === 0) {
    console.log("Tidak ada fixture berskor untuk liga ini.");
    return;
  }
  console.log(`Fixture berskor: ${fixtures.length} (${fixtures[0]!.fixture_date} … ${fixtures.at(-1)!.fixture_date})`);

  const seasonStart = new Date(`${fromArg}T00:00:00Z`);
  const now = new Date();
  let total = 0;
  for (
    let weekStart = isoWeekStart(seasonStart);
    weekStart.getTime() <= now.getTime();
    weekStart = new Date(weekStart.getTime() + 7 * 86_400_000)
  ) {
    const weekEnd = new Date(weekStart.getTime() + 7 * 86_400_000);
    const played = fixtures.filter((f) => new Date(f.fixture_date).getTime() < weekEnd.getTime());
    if (played.length === 0) continue;
    const teams = new Set<string>();
    for (const m of played) { teams.add(m.home_team_name); teams.add(m.away_team_name); }
    const all = played.flatMap((m) => [
      ...perspectives([m], m.home_team_name),
      ...perspectives([m], m.away_team_name),
    ]);
    const leagueAvg = leagueGoalsAgainstAverage(all);
    const weekKey = isoWeekKey(weekStart);
    const snapshotAt = new Date(weekEnd.getTime() - 1000).toISOString();
    const rows: Record<string, unknown>[] = [];
    for (const team of teams) {
      const canonical = canonicalTeamName(team, leagueSlug);
      const blocks = buildDerivedTeamStats(perspectives(played, team), leagueAvg);
      if (Object.keys(blocks).length === 0) continue;
      rows.push({
        league_slug: leagueSlug,
        season,
        team_name: canonical,
        team_key: canonical.toLowerCase(),
        week_key: weekKey,
        snapshot_at: snapshotAt,
        source: "derived_backfill",
        ...blocks,
      });
    }
    /* Gabungkan nama kanonis yang sama (nama panjang vs pendek). */
    const byKey = new Map(rows.map((r) => [`${r["team_key"]}|${r["week_key"]}`, r]));
    const deduped = [...byKey.values()];
    total += deduped.length;
    console.log(`${weekKey}: ${deduped.length} tim dari ${played.length} laga${dryRun ? " (dry-run)" : ""}`);
    if (!dryRun && deduped.length > 0) await restUpsert(cfg, deduped);
  }
  console.log(`Selesai: ${total} baris snapshot ${dryRun ? "(tidak ditulis)" : "tertulis"}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
