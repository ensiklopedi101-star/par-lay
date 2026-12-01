/**
 * Tambal baris prior yang hilang di `team_season_stats` untuk musim
 * acuan backtest (default 2025-26) dari gudang `research_matches`
 * (29 Nov 2026, opsi (a) pemilik setelah uji backtest perdana).
 *
 * Uji backtest 29 Nov 2026: 102 dari 324 fixture terlewat
 * (skippedNoStats) karena timnya tidak punya baris prior — hanya 102
 * baris prior untuk 7 liga. research_matches menyimpan musim penuh
 * 2025-26 (380/306 laga per liga Eropa), jadi statistik tim yang
 * hilang dapat diturunkan deterministik dengan pembangun yang sama
 * dengan derive-missing-team-stats.ts (buildDerivedTeamStats;
 * stats_xg adalah proxy yang disusutkan ke rata-rata liga, bukan xG
 * sungguhan — sama seperti baris turunan yang sudah hidup).
 *
 * Aturan main:
 * - Hanya tim yang BELUM punya baris pada (league_slug, season)
 *   target yang ditulis; baris FootyStats yang sudah ada tidak pernah
 *   ditimpa. Perbandingan memakai nama kanonis agar varian nama
 *   panjang/pendek tidak menciptakan duplikat.
 * - Tim promosi dari divisi bawah memang tidak ada di research divisi
 *   utama — mereka tetap hilang dengan benar (tidak ada prior divisi
 *   utama untuk mereka), dan backtest tetap melewati fixture-nya.
 * - K-League tidak ada di research_matches; liga itu dilewati kajian
 *   ini apa adanya.
 *
 * Penulisan memakai HTTP langsung ke PostgREST. Butuh SUPABASE_URL +
 * SUPABASE_SERVICE_ROLE_KEY.
 *
 * Pakai (per liga, mulai --dry-run):
 *   npx tsx scripts/backfill-prior-season-stats.ts \
 *     --league-slug england-premier-league --season 2025-26 \
 *     --from 2025-08-01 --to 2026-07-01 [--dry-run]
 */
import {
  buildDerivedTeamStats,
  leagueGoalsAgainstAverage,
  type TeamMatchPerspective,
} from "../src/lib/derived-team-stats";
import { canonicalTeamName } from "../src/lib/team-name-cleaner";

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

async function restInsert(cfg: RestConfig, rows: Record<string, unknown>[]): Promise<void> {
  const response = await fetch(`${cfg.baseUrl}/rest/v1/team_season_stats`, {
    method: "POST",
    headers: {
      apikey: cfg.serviceKey,
      Authorization: `Bearer ${cfg.serviceKey}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(rows),
  });
  if (!response.ok) {
    throw new Error(`Insert team_season_stats gagal: HTTP ${response.status} ${await response.text()}`);
  }
}

interface ResearchRow {
  home_team: string;
  away_team: string;
  ft_home: number;
  ft_away: number;
  match_date: string;
}

const MIN_MATCHES = 10;

async function main(): Promise<void> {
  const leagueSlug = argValue("--league-slug");
  const season = argValue("--season") ?? "2025-26";
  const from = argValue("--from");
  const to = argValue("--to");
  const dryRun = process.argv.includes("--dry-run");
  if (!leagueSlug || !from || !to) {
    throw new Error("Argumen wajib: --league-slug --from (YYYY-MM-DD) --to (YYYY-MM-DD); --season opsional (default 2025-26)");
  }
  const baseUrl = process.env["SUPABASE_URL"];
  const serviceKey = process.env["SUPABASE_SERVICE_ROLE_KEY"];
  if (!baseUrl || !serviceKey) throw new Error("SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY wajib di-set");
  const cfg: RestConfig = { baseUrl: baseUrl.replace(/\/$/, ""), serviceKey };

  const existing = await restGet<{ team_name: string }>(
    cfg,
    `team_season_stats?league_slug=eq.${encodeURIComponent(leagueSlug)}&season=eq.${encodeURIComponent(season)}&select=team_name&limit=500`,
  );
  const existingCanonical = new Set(existing.map((r) => canonicalTeamName(r.team_name, leagueSlug).toLowerCase()));
  console.log(`Baris prior yang sudah ada: ${existing.length}`);

  const research = await restGet<ResearchRow>(
    cfg,
    `research_matches?league_slug=eq.${encodeURIComponent(leagueSlug)}&match_date=gte.${from}&match_date=lt.${to}&ft_home=not.is.null&select=home_team,away_team,ft_home,ft_away,match_date&order=match_date.asc&limit=5000`,
  );
  console.log(`Pertandingan research pada jendela: ${research.length}`);
  if (research.length === 0) return;

  /* Kanonikkan nama lebih dulu agar varian ejaan satu klub menyatu. */
  const matches = research.map((r) => ({
    home: canonicalTeamName(r.home_team, leagueSlug),
    away: canonicalTeamName(r.away_team, leagueSlug),
    hg: r.ft_home,
    ag: r.ft_away,
    date: r.match_date,
  }));
  const teams = [...new Set(matches.flatMap((m) => [m.home, m.away]))].sort();
  const missing = teams.filter((t) => !existingCanonical.has(t.toLowerCase()));
  console.log(`Tim di research: ${teams.length}; yang hilang dari prior: ${missing.join(", ") || "-"}`);
  if (missing.length === 0) return;

  const perspectivesOf = (team: string): TeamMatchPerspective[] =>
    matches
      .filter((m) => m.home === team || m.away === team)
      .map((m) => {
        const isHome = m.home === team;
        const gf = isHome ? m.hg : m.ag;
        const ga = isHome ? m.ag : m.hg;
        return {
          gf, ga,
          venue: isHome ? ("H" as const) : ("A" as const),
          result: gf > ga ? ("W" as const) : gf === ga ? ("D" as const) : ("L" as const),
        };
      });
  const perspective = (gf: number, ga: number, venue: "H" | "A"): TeamMatchPerspective => ({
    gf, ga, venue,
    result: gf > ga ? "W" : gf === ga ? "D" : "L",
  });
  const leagueAvg = leagueGoalsAgainstAverage(
    matches.flatMap((m) => [
      perspective(m.hg, m.ag, "H"),
      perspective(m.ag, m.hg, "A"),
    ]),
  );

  const rows: Record<string, unknown>[] = [];
  for (const team of missing) {
    const perspectives = perspectivesOf(team);
    if (perspectives.length < MIN_MATCHES) {
      console.log(`Lewati ${team}: hanya ${perspectives.length} laga (< ${MIN_MATCHES})`);
      continue;
    }
    const blocks = buildDerivedTeamStats(perspectives, leagueAvg);
    if (Object.keys(blocks).length === 0) continue;
    rows.push({
      league_slug: leagueSlug,
      season,
      team_name: team,
      team_key: team.toLowerCase(),
      ...blocks,
    });
  }

  console.log(`Baris prior turunan yang akan ditulis: ${rows.length} (${rows.map((r) => String(r["team_name"])).join(", ") || "-"})`);
  if (dryRun) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (rows.length > 0) await restInsert(cfg, rows);
  console.log("Selesai — prior tertambal. Jalankan ulang backtest; skippedNoStats seharusnya turun.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
