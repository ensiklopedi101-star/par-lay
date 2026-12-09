import { Router, type IRouter } from "express";
import { logger } from "../lib/logger";
import { supabase } from "../lib/supabase-client";
import { canonicalTeamName, teamIdentityKey } from "../lib/team-name-cleaner";
import { groupEquivalentTeamStatsRows, mergeTeamStatsRows } from "../lib/team-stats-merge";
import {
  assessTeamStatsQuality,
  REQUIRED_STAT_KEYS,
} from "../services/ai-analysis";
import { TEAM_STATS_STALE_DAYS } from "../lib/team-stats-freshness";
import { findContradictoryColumns, normalizeStatsRow } from "../lib/stats-integrity";
import {
  seasonHealthStatus,
  summarizeMissingBlocks,
  type LeagueHealthStatus,
} from "../lib/team-stats-health";

const router: IRouter = Router();

type StatsRow = {
  league_slug: string | null;
  team_name: string | null;
  updated_at: string | null;
  [key: string]: unknown;
};

type FixtureRow = {
  fixture_id: number;
  league_name: string | null;
  home_team_name: string | null;
  away_team_name: string | null;
};

function canonicalLeague(value: string): string {
  const canonical = value
    .toLowerCase()
    .trim()
    .replace(/[\/_\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^south-korea-/, "republic-of-korea-");
  // Odds/fixture config uses "spain-laliga", while imported stats use
  // "spain-la-liga". Treat both as the same competition.
  return canonical.replace(/-laliga$/, "-la-liga");
}

function leagueLabel(value: string): string {
  return value
    .split("-")
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function latestDate(values: Array<string | null | undefined>): string | null {
  const valid = values
    .filter((value): value is string => {
      if (!value) return false;
      return Number.isFinite(new Date(value).getTime());
    })
    .sort((a, b) => new Date(b).getTime() - new Date(a).getTime());
  return valid[0] ?? null;
}

router.get("/stats/health", async (_req, res) => {
  try {
    const [{ data: config }, { data: statsRows, error: statsError }] = await Promise.all([
      supabase.from("scheduler_config").select("leagues, scan_days").limit(1).maybeSingle(),
       supabase
         .from("team_season_stats")
         .select(`league_slug, season, team_name, updated_at, ${REQUIRED_STAT_KEYS.join(", ")}`)
         .limit(5000),
    ]);

    if (statsError) throw statsError;

    const configuredLeagues = Array.isArray(config?.leagues)
      ? config.leagues.map((value: unknown) => String(value).trim()).filter(Boolean)
      : [];
    const scanDays = Number.isInteger(Number(config?.scan_days)) ? Number(config?.scan_days) : 11;
    const now = Date.now();
    const staleCutoff = now - TEAM_STATS_STALE_DAYS * 24 * 60 * 60 * 1000;
    const mergedByTeam = new Map<string, StatsRow>();

    const groupedStatsRows = groupEquivalentTeamStatsRows(
      (statsRows ?? []) as unknown as Array<Record<string, unknown>>,
    ) as unknown as StatsRow[];
    for (const row of groupedStatsRows) {
      if (!row.league_slug) continue;
      const canonicalTeam = canonicalTeamName(String(row.team_name ?? ""), row.league_slug);
      if (!canonicalTeam) continue;
      const key = [
        canonicalLeague(row.league_slug),
        String(row.season ?? ""),
        teamIdentityKey(canonicalTeam, row.league_slug),
      ].join("::");
      const current = mergedByTeam.get(key);
      const merged = mergeTeamStatsRows(current ? [current, row] : [row]) as StatsRow;
      merged.team_name = canonicalTeam;
      merged.league_slug = row.league_slug;
      mergedByTeam.set(key, merged);
    }

    const rowsByLeague = new Map<string, StatsRow[]>();
    for (const row of mergedByTeam.values()) {
      const key = canonicalLeague(String(row.league_slug));
      const current = rowsByLeague.get(key) ?? [];
      current.push(row);
      rowsByLeague.set(key, current);
    }

    const leagueInputs = configuredLeagues.length > 0
      ? configuredLeagues
      : Array.from(rowsByLeague.keys());
    const healthByKey = new Map<string, {
      slug: string;
      name: string;
      statsRows: number;
      teamsCovered: number;
      teamsComplete: number;
      teamsIncomplete: number;
      latestUpdatedAt: string | null;
      ageDays: number | null;
      status: LeagueHealthStatus;
      /** Blok wajib yang hilang pada musim terbaru (untuk status incomplete). */
      missingBlocks: Array<{ key: string; teams: number }>;
      /** Rincian per musim — dulu dua musim tercampur dalam satu angka. */
      bySeason: Array<{
        season: string;
        rows: number;
        teams: number;
        complete: number;
        incomplete: number;
        latestUpdatedAt: string | null;
        ageDays: number | null;
        status: LeagueHealthStatus;
        missingBlocks: Array<{ key: string; teams: number }>;
      }>;
      /** Blok yang isinya milik kolom lain (mis. "Conceded" di kolom scored). */
      contradictoryBlocks: number;
      /** Blok yang diisi ulang dari `stats_team_form` (o25/under). */
      derivedBlocks: number;
    }>();

    /*
     * Metrik health sebelumnya menghitung BARIS, bukan tim. Karena satu tim
     * bisa punya satu baris musim berjalan dan satu baris musim lalu, EPL
     * tampil "teamsCovered 20" tetapi "teamsComplete 37" (20 + 17) — angka
     * yang mustahil dan menutupi liga yang sebenarnya tidak lengkap.
     * Sekarang: cakupan dihitung per tim, kelengkapan dihitung pada musim
     * terbaru, dan setiap musim punya rinciannya sendiri.
     */
    for (const slug of leagueInputs) {
      const key = canonicalLeague(slug);
      if (healthByKey.has(key)) continue;
      const rows = rowsByLeague.get(key) ?? [];

      const rowsBySeason = new Map<string, StatsRow[]>();
      for (const row of rows) {
        const season = String(row.season ?? "");
        const bucket = rowsBySeason.get(season) ?? [];
        bucket.push(row);
        rowsBySeason.set(season, bucket);
      }
      const seasonKeys = Array.from(rowsBySeason.keys()).sort((a, b) => b.localeCompare(a));

      let contradictoryBlocks = 0;
      let derivedBlocks = 0;
      const bySeason = seasonKeys.map((season) => {
        const seasonRows = rowsBySeason.get(season) ?? [];
        let complete = 0;
        const missingKeysPerRow: Array<readonly string[]> = [];
        for (const row of seasonRows) {
          const contradictory = findContradictoryColumns(row);
          contradictoryBlocks += contradictory.length;
          if (contradictory.length === 0) {
            /*
             * Kualitas dinilai setelah normalisasi supaya blok yang bisa
             * direkonstruksi (o25 dari form) tidak dihitung "hilang" —
             * tetapi jumlah blok turunan tetap dilaporkan terpisah.
             */
            const normalized = normalizeStatsRow(row);
            derivedBlocks += normalized.derived.length;
            const quality = assessTeamStatsQuality(normalized.stats);
            if (quality.valid) complete += 1;
            else missingKeysPerRow.push(quality.missingKeys);
          }
        }
        const latestUpdatedAt = latestDate(seasonRows.map((row) => row.updated_at));
        return {
          season,
          rows: seasonRows.length,
          teams: new Set(seasonRows.map((row) => row.team_name).filter(Boolean)).size,
          complete,
          incomplete: Math.max(0, seasonRows.length - complete),
          latestUpdatedAt,
          ageDays: latestUpdatedAt
            ? Math.max(0, Math.floor((now - new Date(latestUpdatedAt).getTime()) / (24 * 60 * 60 * 1000)))
            : null,
          /* Baris ADA tetapi tak satu pun lengkap = "incomplete", bukan
           * "missing" — dashboard dulu menulis "belum ada" untuk data
           * yang sebenarnya sudah masuk sebagian (Serie A, 8 Des 2026). */
          status: seasonHealthStatus({
            rows: seasonRows.length,
            complete,
            latestUpdatedAt,
            staleCutoffMs: staleCutoff,
          }),
          missingBlocks: summarizeMissingBlocks(missingKeysPerRow),
        };
      });

      const latestSeason = bySeason[0];
      const latestUpdatedAt = latestSeason?.latestUpdatedAt ?? null;
      const ageDays = latestSeason?.ageDays ?? null;
      healthByKey.set(key, {
        slug,
        name: leagueLabel(slug),
        statsRows: rows.length,
        teamsCovered: new Set(rows.map((row) => row.team_name).filter(Boolean)).size,
        teamsComplete: latestSeason?.complete ?? 0,
        teamsIncomplete: latestSeason ? Math.max(0, latestSeason.teams - latestSeason.complete) : 0,
        latestUpdatedAt,
        ageDays,
        status: latestSeason?.status ?? "missing",
        missingBlocks: latestSeason?.missingBlocks ?? [],
        bySeason,
        contradictoryBlocks,
        derivedBlocks,
      });
    }

    const { data: activeParlays, error: parlaysError } = await supabase
      .from("parlays")
      .select("id, parlay_name, legs_count, created_at")
      .eq("status", "active")
      .gte("legs_count", 2)
      .order("created_at", { ascending: false })
      .limit(20);
    if (parlaysError) throw parlaysError;

    const parlayIds = (activeParlays ?? []).map((parlay) => String(parlay.id));
    const { data: legRows, error: legsError } = parlayIds.length > 0
      ? await supabase.from("parlay_legs").select("parlay_id, fixture_id").in("parlay_id", parlayIds)
      : { data: [], error: null };
    if (legsError) throw legsError;

    const fixtureIds = Array.from(new Set((legRows ?? []).map((leg) => Number(leg.fixture_id)).filter(Number.isFinite)));
    const { data: fixtureRows, error: fixturesError } = fixtureIds.length > 0
      ? await supabase.from("fixtures").select("fixture_id, league_name, home_team_name, away_team_name").in("fixture_id", fixtureIds)
      : { data: [], error: null };
    if (fixturesError) throw fixturesError;

    const fixturesById = new Map(
      ((fixtureRows ?? []) as FixtureRow[]).map((fixture) => [Number(fixture.fixture_id), fixture]),
    );
    const legsByParlay = new Map<string, number[]>();
    for (const leg of legRows ?? []) {
      const current = legsByParlay.get(String(leg.parlay_id)) ?? [];
      current.push(Number(leg.fixture_id));
      legsByParlay.set(String(leg.parlay_id), current);
    }

    const parlayReminders = (activeParlays ?? []).map((parlay) => {
      const leagues = Array.from(new Set(
        (legsByParlay.get(String(parlay.id)) ?? [])
          .map((fixtureId) => fixturesById.get(fixtureId)?.league_name)
          .filter((value): value is string => Boolean(value)),
      ));
      const missingLeagues = leagues.filter((league) => healthByKey.get(canonicalLeague(league))?.status === "missing");
      const incompleteLeagues = leagues.filter((league) => healthByKey.get(canonicalLeague(league))?.status === "incomplete");
      const staleLeagues = leagues.filter((league) => {
        const health = healthByKey.get(canonicalLeague(league));
        if (!health || health.status === "missing") return false;
        return health.status === "stale" ||
          (health.latestUpdatedAt !== null && new Date(health.latestUpdatedAt).getTime() < new Date(parlay.created_at).getTime());
      });
      return {
        parlayId: String(parlay.id),
        parlayName: String(parlay.parlay_name ?? "AI Parlay"),
        legsCount: Number(parlay.legs_count ?? 0),
        createdAt: parlay.created_at,
        leagues,
        missingLeagues,
        incompleteLeagues,
        staleLeagues,
        needsUpdate: missingLeagues.length > 0 || incompleteLeagues.length > 0 || staleLeagues.length > 0,
      };
    }).filter((reminder) => reminder.needsUpdate);

    const leagues = Array.from(healthByKey.values()).sort((a, b) => {
      const order: Record<LeagueHealthStatus, number> = { missing: 0, incomplete: 1, stale: 2, current: 3 };
      return order[a.status] - order[b.status] || a.name.localeCompare(b.name);
    });

    res.json({
      scanDays,
      staleAfterDays: TEAM_STATS_STALE_DAYS,
      totalLeagues: leagues.length,
      coveredLeagues: leagues.filter((league) => league.status !== "missing").length,
      missingLeagues: leagues.filter((league) => league.status === "missing"),
      incompleteLeagues: leagues.filter((league) => league.status === "incomplete"),
      staleLeagues: leagues.filter((league) => league.status === "stale"),
      leagues,
      parlayReminders,
      checkedAt: new Date().toISOString(),
    });
  } catch (err) {
    logger.error({ err }, "Failed to build team stats health summary");
    res.status(500).json({ error: "Failed to load team stats health" });
  }
});

export default router;