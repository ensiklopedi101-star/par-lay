import { logger } from "../lib/logger";
import { supabase } from "../lib/supabase-client";
import { fetchWithTimeout, resolveRequestTimeoutMs } from "../lib/http";
import { ODDS_MULTI_BATCH_SIZE, chunkItems, isScheduleCandidate } from "../lib/sync-plan";
import { providerMarketNames } from "../lib/odds-market";
import {
  classifyOddsMarket,
  normalizeMarketToken,
  type SupportedOddsMarket,
} from "../lib/odds-market";
export { classifyOddsMarket };
export type { SupportedOddsMarket };

const BASE_URL = "https://api.odds-api.io/v3";
const SUPABASE_PAGE_SIZE = 1000;

let syncRunning = false;
export function isSyncRunning(): boolean { return syncRunning; }

const MAX_EVENTS_PER_SYNC = 40;
const UPCOMING_WINDOW_DAYS = 10;
/* `/events` tanpa `limit` hanya mengembalikan 20 event terdekat (terverifikasi
 * 2026-11-12). Dengan `limit=200` + `skip`, EPL mengembalikan jadwal sampai
 * 2027-02-06. `limit` di atas 200 tidak menambah hasil — 200 adalah plafon. */
const EVENTS_PAGE_SIZE = 200;
const EVENTS_MAX_PAGES = 2;
// Pilihan buku sesuai paket free odds-api.io (2026-11): 1xbet + M88.
// Bet365 kini berbayar sehingga permintaan yang menyebutnya ditolak API.
export const DEFAULT_BOOKMAKERS = "1xbet,M88";
// Batas waktu satu siklus sync. Vercel Hobby memotong fungsi pada 60 detik;
// berhenti jauh sebelum batas supaya finishSyncRun sempat menutup baris
// sync_runs — baris yang tertinggal "running" itulah yang tampil "Berjalan".
const DEFAULT_SYNC_TIME_BUDGET_MS = 45_000;
export function getSyncTimeBudgetMs(): number {
  const raw = Number(process.env["SYNC_TIME_BUDGET_MS"]);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SYNC_TIME_BUDGET_MS;
}
export const DEFAULT_MARKETS: SupportedOddsMarket[] = ["ML", "Totals", "AH", "HT", "BTTS"];
/* TTL refresh HARUS di bawah umur maksimum odds terverifikasi untuk
 * analisis (MAX_VERIFIED_ODDS_AGE_MS, bawaan 3 jam di
 * market-odds-readiness.ts). Saat TTL ini 6 jam, ada jendela 3–6 jam
 * di mana fixture "sudah punya odds" tetapi engine menolaknya sebagai
 * basi — analisis gagal sia-sia dan bisa kehilangan kick-off pada
 * hari padat (audit cakupan 8 Des 2026). 2 jam memberi ruang satu
 * siklus sync jam-an penuh sebelum odds kedaluwarsa untuk analisis. */
const ODDS_REFRESH_HOURS = 2;
/** Seberapa jauh ke belakang "pernah ter-cover" dinilai untuk prioritas sync. */
const SYNC_COVERAGE_LOOKBACK_DAYS = 14;
const ACTIVE_LEAGUE_CACHE_MS = 6 * 60 * 60 * 1000;
const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RATE_LIMIT_BACKOFF_SECONDS = 300;

let activeLeagueCache: { slugs: Set<string>; expiresAt: number } | null = null;

export type OddsRefreshFixtureStatus =
  | "refreshed"
  | "rate_limited"
  | "missing_odds"
  | "failed"
  | "skipped";

export interface OddsRefreshFixtureResult {
  fixtureId: number;
  status: OddsRefreshFixtureStatus;
  retryAfterSeconds?: number;
  errorMessage?: string;
}

let lastOddsRefreshState: {
  lastRateLimitedAt: string | null;
  retryAfterSeconds: number | null;
  fixtureIds: number[];
} = {
  lastRateLimitedAt: null,
  retryAfterSeconds: null,
  fixtureIds: [],
};

export function getOddsRefreshState() {
  return { ...lastOddsRefreshState, fixtureIds: [...lastOddsRefreshState.fixtureIds] };
}

function normalizeBookmakerName(name: string): string {
  return name.toLowerCase().replace(/\s*\(no latency\)\s*/g, "").trim();
}

export function normalizeScanDays(value: unknown, fallback = UPCOMING_WINDOW_DAYS): number {
  const days = Number(value);
  return Number.isInteger(days) && days >= 1 && days <= 90 ? days : fallback;
}

export async function getConfiguredScanDays(): Promise<number> {
  try {
    const { data, error } = await supabase
      .from("scheduler_config")
      .select("scan_days")
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return normalizeScanDays(data?.scan_days);
  } catch (err) {
    logger.warn({ err }, "RADAR: Failed to load scan_days — using default odds window");
    return UPCOMING_WINDOW_DAYS;
  }
}

export function normalizeConfiguredMarkets(values: unknown): SupportedOddsMarket[] {
  if (!Array.isArray(values)) return [...DEFAULT_MARKETS];
  const normalized = new Set<SupportedOddsMarket>();
  for (const value of values) {
    const token = normalizeMarketToken(value);
    if (token === "ml" || token === "1x2" || token.includes("match_result") || token.includes("match_winner")) normalized.add("ML");
    else if (token === "totals" || token === "ou" || token.includes("over_under") || token.includes("alternate_total") || token.includes("total")) normalized.add("Totals");
    else if (token === "ah" || token.includes("asian_handicap") || token.includes("alternate_spread") || token.includes("handicap") || token.includes("spread")) normalized.add("AH");
    else if (token === "ht" || token.includes("half_time") || token.includes("halftime") || token.includes("ht_result") || token.includes("first_half")) normalized.add("HT");
    else if (token === "btts" || token.includes("both_teams") || token.includes("both_team")) normalized.add("BTTS");
  }
  return normalized.size > 0 ? Array.from(normalized) : [...DEFAULT_MARKETS];
}

export async function getConfiguredMarkets(): Promise<SupportedOddsMarket[]> {
  try {
    const { data, error } = await supabase
      .from("scheduler_config")
      .select("markets")
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return normalizeConfiguredMarkets(data?.markets);
  } catch (err) {
    logger.warn({ err }, "RADAR: Failed to load markets — using all supported markets");
    return [...DEFAULT_MARKETS];
  }
}

/**
 * Gabungkan daftar bookmaker dari scheduler_config menjadi parameter koma
 * yang dimengerti endpoint /v3/odds (mis. "1xbet,M88"). Konfigurasi kosong
 * atau rusak jatuh ke DEFAULT_BOOKMAKERS — bukan ke Bet365 yang sudah berbayar.
 */
export function normalizeConfiguredBookmakers(values: unknown): string {
  if (!Array.isArray(values)) return DEFAULT_BOOKMAKERS;
  const names = values
    .filter((value): value is string | number => typeof value === "string" || typeof value === "number")
    .map((value) => String(value).trim())
    .filter((value) => value.length > 0);
  return names.length > 0 ? names.join(",") : DEFAULT_BOOKMAKERS;
}

export async function getConfiguredBookmakers(): Promise<string> {
  try {
    const { data, error } = await supabase
      .from("scheduler_config")
      .select("bookmakers")
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return normalizeConfiguredBookmakers(data?.bookmakers);
  } catch (err) {
    logger.warn({ err }, "RADAR: Failed to load bookmakers — using default list");
    return DEFAULT_BOOKMAKERS;
  }
}

function redactApiKey(url: string): string {
  return url.replace(/([?&]apiKey=)[^&]*/i, "$1[REDACTED]");
}

interface SyncRunRecord {
  id: number;
  started_at: string;
  finished_at: string | null;
  status: string;
  leagues: string[];
  events_fetched: number;
  events_inserted: number;
  odds_fetched: number;
  errors: number;
  rate_limited_seconds: number;
  error_message: string | null;
}

async function startSyncRun(leagues: string[]): Promise<number | null> {
  try {
    const { data, error } = await supabase
      .from("sync_runs")
      .insert({
        started_at: new Date().toISOString(),
        status: "running",
        leagues,
      })
      .select("id")
      .single();
    if (error) throw error;
    return (data?.id as number) ?? null;
  } catch (err) {
    logger.warn({ err }, "sync_runs insert failed; status tracking disabled");
    return null;
  }
}

async function finishSyncRun(
  id: number | null,
  status: "completed" | "partial" | "failed",
  stats: {
    events_fetched?: number;
    events_inserted?: number;
    odds_fetched?: number;
    errors?: number;
    rate_limited_seconds?: number;
    error_message?: string;
  },
) {
  if (!id) return;
  try {
    await supabase
      .from("sync_runs")
      .update({
        finished_at: new Date().toISOString(),
        status,
        ...stats,
      })
      .eq("id", id);
  } catch (err) {
    logger.warn({ err, id }, "sync_runs update failed");
  }
}

async function updateSyncRunStats(
  id: number | null,
  stats: Pick<SyncRunRecord, "events_fetched" | "events_inserted" | "odds_fetched" | "errors">,
): Promise<void> {
  if (!id) return;
  try {
    const { error } = await supabase
      .from("sync_runs")
      .update(stats)
      .eq("id", id);
    if (error) throw error;
  } catch (err) {
    logger.warn({ err, id }, "sync_runs per-league update failed");
  }
}

export interface LeagueConfig {
  slug: string;
  name: string;
}

export const DEFAULT_LEAGUES: LeagueConfig[] = [
  { slug: "england-premier-league", name: "Premier League (EPL)" },
  { slug: "england-championship", name: "Championship" },
  { slug: "spain-laliga", name: "La Liga" },
  { slug: "italy-serie-a", name: "Serie A" },
  { slug: "france-ligue-1", name: "Ligue 1" },
  { slug: "netherlands-eredivisie", name: "Eredivisie" },
  { slug: "germany-bundesliga", name: "Bundesliga" },
  { slug: "republic-of-korea-k-league-1", name: "K-League 1" },
  { slug: "china-chinese-super-league", name: "Chinese Super League" },
  { slug: "japan-j1-league", name: "J1 League (Japan)" },
  { slug: "uefa-europa-league", name: "UEFA Europa League" },
  { slug: "uefa-champions-league", name: "UEFA Champions League" },
];

export class RateLimitError extends Error {
  constructor(public retryAfterSeconds: number) {
    super(`Rate limited — retry in ${retryAfterSeconds}s`);
  }
}

interface ApiLeague {
  slug: string;
  name: string;
  eventsCount: number;
}

interface ApiOddsEntry {
  hdp?: number | string;
  over?: string;
  under?: string;
  home?: string;
  draw?: string;
  away?: string;
  yes?: string;
  no?: string;
  [key: string]: unknown;
}

interface ApiMarket {
  name: string;
  odds: ApiOddsEntry[];
}

interface ApiEvent {
  id: number;
  home: string;
  away: string;
  date: string;
  status: string;
  /* Skor tersedia ketika status = "FT" / "AET" / "PEN" */
  home_goals?: number | string | null;
  away_goals?: number | string | null;
  home_goals_ht?: number | string | null;
  away_goals_ht?: number | string | null;
  scores?: {
    home?: number | string | null;
    away?: number | string | null;
    home_ht?: number | string | null;
    away_ht?: number | string | null;
    periods?: Record<string, {
      home?: number | string | null;
      away?: number | string | null;
    }>;
  };
  result?: {
    home?: number | string | null;
    away?: number | string | null;
  };
  bookmakers?: Record<string, ApiMarket[]>;
}

interface SettlementFixture {
  fixture_id: number;
  league_name: string | null;
  fixture_date: string | null;
}

export interface SettlementResultsRefresh {
  requested: number;
  refreshed: number;
  refreshedFixtureIds: number[];
  notFound: number;
  skipped: number;
  errors: number;
  rateLimitedSeconds?: number;
}

function parseRetryAfter(body: string, headerValue?: string | null): number {
  if (headerValue != null && headerValue.trim() !== "") {
    const headerSeconds = Number(headerValue);
    if (Number.isFinite(headerSeconds) && headerSeconds >= 0) {
      return Math.ceil(headerSeconds);
    }
  }
  const match = body.match(/resets in (\d+) minutes? and (\d+) seconds?/);
  if (match) return parseInt(match[1]!) * 60 + parseInt(match[2]!);
  return 3600;
}

async function apiGet<T>(url: string, label: string): Promise<T> {
   logger.info({ url: redactApiKey(url), label }, "RADAR: HTTP request to Odds-API");
  /*
   * WAJIB memakai batas waktu. `fetch()` tanpa timeout pernah menahan satu
   * event selama 9 menit (run 568) — anggaran 45 detik tidak berguna bila
   * prosesnya sedang menunggu koneksi yang tidak pernah menjawab.
   */
  const res = await fetchWithTimeout(url, {}, resolveRequestTimeoutMs(process.env["ODDS_API_TIMEOUT_MS"]));
  logger.info({ status: res.status, statusText: res.statusText, label, ok: res.ok }, "RADAR: HTTP response from Odds-API");
  if (res.status === 429) {
    const body = await res.text().catch(() => "");
    const retryAfterSeconds = parseRetryAfter(body, res.headers.get("retry-after"));
    logger.warn({ body, retryAfter: retryAfterSeconds, label }, "RADAR: Rate limited by Odds-API");
    throw new RateLimitError(retryAfterSeconds);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    logger.error({ body, status: res.status, statusText: res.statusText, label }, "RADAR: Odds-API HTTP error");
    throw new Error(`odds-api.io ${res.status} [${label}]: ${body}`);
  }
  return res.json() as Promise<T>;
}

export async function fetchActiveLeagueSlugs(apiKey: string): Promise<Set<string>> {
  if (activeLeagueCache && activeLeagueCache.expiresAt > Date.now()) {
    logger.info({ count: activeLeagueCache.slugs.size }, "RADAR: Using cached active leagues");
    return activeLeagueCache.slugs;
  }
  try {
    const url = `${BASE_URL}/leagues?apiKey=${apiKey}&sport=football&all=true`;
     logger.info({ url: redactApiKey(url) }, "RADAR: Fetching active leagues from Odds-API");
    const data = await apiGet<ApiLeague[]>(url, "leagues");
    logger.info({ rawData: data, dataLength: data?.length }, "RADAR: Response from Odds-API leagues");
    const filtered = data.filter((l) => l.eventsCount > 0);
    logger.info({ filteredCount: filtered.length, slugs: filtered.map((l) => l.slug) }, "RADAR: Active leagues after filtering");
    const slugs = new Set(filtered.map((l) => l.slug));
    activeLeagueCache = { slugs, expiresAt: Date.now() + ACTIVE_LEAGUE_CACHE_MS };
    return slugs;
  } catch (err) {
    if (err instanceof RateLimitError) throw err;
    logger.error({ err }, "RADAR: Failed to fetch active leagues");
    return new Set();
  }
}

export async function fetchLeagueEvents(leagueSlug: string, apiKey: string): Promise<ApiEvent[]> {
  const cached = leagueEventsCache.get(leagueSlug);
  if (cached && Date.now() - cached.at < LEAGUE_EVENTS_CACHE_MS) {
    return cached.events;
  }

  const collected: ApiEvent[] = [];
  const seen = new Set<number>();

  for (let page = 0; page < EVENTS_MAX_PAGES; page++) {
    const params = new URLSearchParams({
      apiKey,
      sport: "football",
      league: leagueSlug,
      status: "pending",
      limit: String(EVENTS_PAGE_SIZE),
      skip: String(page * EVENTS_PAGE_SIZE),
    });
    const url = `${BASE_URL}/events?${params}`;
    logger.info(
      { url: redactApiKey(url), leagueSlug, page },
      "RADAR: Fetching league events from Odds-API",
    );
    const data = await apiGet<ApiEvent | ApiEvent[]>(url, `events:${leagueSlug}:${page}`);
    const batch = Array.isArray(data) ? data : [data];

    for (const event of batch) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      collected.push(event);
    }

    /* Halaman terakhir bila hasilnya kurang dari plafon. */
    if (batch.length < EVENTS_PAGE_SIZE) break;
  }

  leagueEventsCache.set(leagueSlug, { events: collected, at: Date.now() });
  logger.info(
    { leagueSlug, events: collected.length, pages: Math.max(1, Math.ceil(collected.length / EVENTS_PAGE_SIZE)) },
    "RADAR: League events collected",
  );
  return collected;
}

async function fetchEventOdds(
  eventId: number,
  apiKey: string,
  bookmakers: string,
  requestedMarkets: SupportedOddsMarket[] = DEFAULT_MARKETS,
): Promise<ApiEvent> {
  const params = new URLSearchParams({ apiKey, eventId: String(eventId), bookmakers });
  /* Tanpa filter ini penyedia mengirim SEMUA pasar — termasuk Correct Score
   * (100+ hasil) dan corners — sehingga satu event bisa puluhan kilobyte. */
  const marketNames = providerMarketNames(requestedMarkets);
  if (marketNames.length > 0) params.set("markets", marketNames.join(","));
  const url = `${BASE_URL}/odds?${params}`;
  logger.info({ url: redactApiKey(url), eventId, bookmakers }, "RADAR: Fetching event odds from Odds-API");
  const result = await apiGet<ApiEvent>(url, `odds:${eventId}`);
  logger.info({ eventId, hasBookmakers: !!result.bookmakers, bookmakerCount: result.bookmakers ? Object.keys(result.bookmakers).length : 0 }, "RADAR: Response from Odds-API odds");
  return result;
}

function parseScore(value: unknown): number | null {
  if (value == null || value === "") return null;
  const score = Number(value);
  return Number.isInteger(score) && score >= 0 ? score : null;
}

function isFinalEventStatus(status: unknown): boolean {
  const normalized = String(status ?? "").trim().toLowerCase();
  return ["ft", "aet", "pen", "finished", "completed", "final", "settled"].includes(normalized);
}

function eventScores(event: ApiEvent): {
  homeGoals: number | null;
  awayGoals: number | null;
  homeGoalsHT: number | null;
  awayGoalsHT: number | null;
} {
  return {
    homeGoals: parseScore(event.home_goals ?? event.scores?.home ?? event.result?.home),
    awayGoals: parseScore(event.away_goals ?? event.scores?.away ?? event.result?.away),
    homeGoalsHT: parseScore(
      event.home_goals_ht ?? event.scores?.home_ht ?? event.scores?.periods?.p1?.home,
    ),
    awayGoalsHT: parseScore(
      event.away_goals_ht ?? event.scores?.away_ht ?? event.scores?.periods?.p1?.away,
    ),
  };
}

async function fetchHistoricalLeagueEvents(
  leagueSlug: string,
  from: string,
  to: string,
  apiKey: string,
): Promise<ApiEvent[]> {
  const params = new URLSearchParams({
    apiKey,
    sport: "football",
    league: leagueSlug,
    from,
    to,
  });
  const url = `${BASE_URL}/historical/events?${params}`;
  logger.info(
    { url: redactApiKey(url), leagueSlug, from, to },
    "RADAR: Fetching historical results from Odds-API",
  );
  const data = await apiGet<ApiEvent[] | ApiEvent>(url, `historical-events:${leagueSlug}`);
  return Array.isArray(data) ? data : [data];
}

/**
 * Refresh only fixtures connected to unsettled predictions.
 *
 * The normal odds sync intentionally requests pending events. Settlement needs
 * a separate historical-events request because completed events leave that
 * pending feed. Historical results are written only when the provider returns
 * a final status and both full-time scores.
 */
export async function refreshFixtureResultsForSettlement(
  fixtureIds: number[],
): Promise<SettlementResultsRefresh> {
  const uniqueIds = [...new Set(fixtureIds.filter((id) => Number.isInteger(id)))];
  const result: SettlementResultsRefresh = {
    requested: uniqueIds.length,
    refreshed: 0,
    refreshedFixtureIds: [],
    notFound: 0,
    skipped: 0,
    errors: 0,
  };

  if (uniqueIds.length === 0) return result;

  const apiKey = process.env["ODDS_API_KEY"];
  if (!apiKey) {
    logger.warn("[SETTLEMENT] ODDS_API_KEY tidak tersedia — refresh hasil dilewati");
    result.skipped = uniqueIds.length;
    return result;
  }

  const { data: fixtures, error: fixtureError } = await supabase
    .from("fixtures")
    .select("fixture_id, league_name, fixture_date")
    .in("fixture_id", uniqueIds) as { data: SettlementFixture[] | null; error: Error | null };

  if (fixtureError) {
    logger.error({ err: fixtureError }, "[SETTLEMENT] Gagal membaca fixture untuk refresh hasil");
    result.errors = uniqueIds.length;
    return result;
  }

  const knownFixtures = (fixtures ?? []).filter(
    (fixture) => fixture.league_name && fixture.fixture_date,
  );
  result.notFound += uniqueIds.length - knownFixtures.length;

  const byLeague = new Map<string, SettlementFixture[]>();
  for (const fixture of knownFixtures) {
    const league = fixture.league_name!.trim();
    const current = byLeague.get(league) ?? [];
    current.push(fixture);
    byLeague.set(league, current);
  }

  const now = Date.now();
  const leagueEntries = [...byLeague.entries()];
  for (let leagueIndex = 0; leagueIndex < leagueEntries.length; leagueIndex++) {
    const [leagueSlug, leagueFixtures] = leagueEntries[leagueIndex]!;
    /*
     * Odds-API limits historical queries to a 31-day span. Active
     * predictions normally fall inside this window; older rows are left
     * untouched rather than making a large, quota-expensive backfill.
     */
    const fixtureTimes = leagueFixtures
      .map((fixture) => new Date(fixture.fixture_date!).getTime())
      .filter((time) => Number.isFinite(time) && time <= now);
    if (fixtureTimes.length === 0) {
      result.skipped += leagueFixtures.length;
      continue;
    }

    const fromTime = Math.max(Math.min(...fixtureTimes) - 24 * 60 * 60 * 1000, now - 31 * 24 * 60 * 60 * 1000);
    const from = new Date(fromTime).toISOString();
    const to = new Date(now).toISOString();

    let events: ApiEvent[];
    try {
      events = await fetchHistoricalLeagueEvents(leagueSlug, from, to, apiKey);
    } catch (err) {
      if (err instanceof RateLimitError) {
        result.rateLimitedSeconds = Math.max(result.rateLimitedSeconds ?? 0, err.retryAfterSeconds);
        result.errors += leagueFixtures.length;
        const remainingFixtures = leagueEntries
          .slice(leagueIndex + 1)
          .reduce((count, [, fixturesForLeague]) => count + fixturesForLeague.length, 0);
        result.skipped += remainingFixtures;
        logger.warn(
          {
            leagueSlug,
            retryAfterSeconds: err.retryAfterSeconds,
            skippedRemainingFixtures: remainingFixtures,
          },
          "[SETTLEMENT] Rate limit tercapai — menghentikan refresh untuk run ini",
        );
        break;
      }
      result.errors += leagueFixtures.length;
      logger.error({ err, leagueSlug }, "[SETTLEMENT] Gagal mengambil hasil historis dari Odds-API");
      continue;
    }

    const eventsById = new Map(events.map((event) => [event.id, event]));
    for (const fixture of leagueFixtures) {
      const event = eventsById.get(fixture.fixture_id);
      if (!event || !isFinalEventStatus(event.status)) {
        result.notFound++;
        continue;
      }

      const scores = eventScores(event);
      if (scores.homeGoals == null || scores.awayGoals == null) {
        result.skipped++;
        logger.warn(
          { fixtureId: fixture.fixture_id, status: event.status },
          "[SETTLEMENT] Event final tanpa skor lengkap — tidak disimpan",
        );
        continue;
      }

      const payload: Record<string, unknown> = {
        status_short: event.status,
        status_long: event.status,
        home_goals: scores.homeGoals,
        away_goals: scores.awayGoals,
        last_updated: new Date().toISOString(),
      };
      if (scores.homeGoalsHT != null) payload.home_goals_ht = scores.homeGoalsHT;
      if (scores.awayGoalsHT != null) payload.away_goals_ht = scores.awayGoalsHT;

      const { error } = await supabase
        .from("fixtures")
        .update(payload)
        .eq("fixture_id", fixture.fixture_id);
      if (error) {
        result.errors++;
        logger.error(
          { err: error, fixtureId: fixture.fixture_id },
          "[SETTLEMENT] Gagal menyimpan skor final dari Odds-API",
        );
        continue;
      }

      result.refreshed++;
      result.refreshedFixtureIds.push(fixture.fixture_id);
      logger.info(
        {
          fixtureId: fixture.fixture_id,
          status: event.status,
          homeGoals: scores.homeGoals,
          awayGoals: scores.awayGoals,
        },
        "[SETTLEMENT] Skor final berhasil di-refresh dari Odds-API",
      );
    }
  }

  return result;
}

function buildOddsMovementRow(
  fixtureId: number,
  bookmaker: string,
  market: ApiMarket,
  capturedAt: string,
): Record<string, unknown> | null {
  const name = (market.name ?? "").toLowerCase();
  const o = market.odds[0] ?? {};
  const marketClass = classifyOddsMarket(name);

  let newOdds: Record<string, number | null>;

  if (marketClass === "ML" || marketClass === "HT") {
    newOdds = {
      home_odds: o.home  ? parseFloat(o.home as string)  : null,
      away_odds: o.away  ? parseFloat(o.away as string)  : null,
      draw_odds: o.draw  ? parseFloat(o.draw as string)  : null,
    };
  } else if (marketClass === "Totals") {
    newOdds = {
      over_odds:  o.over  ? parseFloat(o.over  as string) : null,
      under_odds: o.under ? parseFloat(o.under as string) : null,
    };
  } else if (marketClass === "BTTS") {
    newOdds = {
      btts_yes: o.yes ? parseFloat(o.yes as string) : null,
      btts_no:  o.no  ? parseFloat(o.no  as string) : null,
    };
  } else if (marketClass === "AH") {
    newOdds = {
      home_odds: o.home  ? parseFloat(o.home  as string) : null,
      away_odds: o.away  ? parseFloat(o.away  as string) : null,
    };
  } else {
    return null; /* market tidak dikenal — skip */
  }

  return {
    fixture_id: String(fixtureId),
    bookmaker,
    market_type: market.name,
    captured_at: capturedAt,
    ...newOdds,
  };
}

async function saveOddsMovementBatch(
  fixtureId: number,
  movementRows: Array<{ bookmaker: string; market: ApiMarket; row: Record<string, unknown> }>,
): Promise<void> {
  if (movementRows.length === 0) return;
  try {
    const { data: latestRows, error: latestError } = await supabase
      .from("odds_movement_history")
      .select("bookmaker, market_type, captured_at, home_odds, away_odds, draw_odds, over_odds, under_odds, btts_yes, btts_no")
      .eq("fixture_id", String(fixtureId))
      .order("captured_at", { ascending: false });
    if (latestError) throw latestError;

    const latestByKey = new Map<string, Record<string, unknown>>();
    for (const latest of (latestRows ?? []) as Array<Record<string, unknown>>) {
      const key = `${String(latest.bookmaker)}::${String(latest.market_type)}`;
      if (!latestByKey.has(key)) latestByKey.set(key, latest);
    }

    const changedRows = movementRows.filter(({ bookmaker, market, row }) => {
      const latest = latestByKey.get(`${bookmaker}::${market.name}`);
      if (!latest) return true;
      return Object.entries(row).some(([key, value]) => {
        if (key === "fixture_id" || key === "bookmaker" || key === "market_type" || key === "captured_at") return false;
        const previous = latest[key];
        if (value === null && previous === null) return false;
        if (value === null || previous === null || value === undefined || previous === undefined) return true;
        return Math.abs(Number(value) - Number(previous)) >= 0.005;
      });
    });

    if (changedRows.length === 0) return;
    const { error } = await supabase
      .from("odds_movement_history")
      .insert(changedRows.map(({ row }) => row));
    if (error) throw error;
    logger.info({ fixtureId, inserted: changedRows.length }, "RADAR: Odds movement batch saved");
  } catch (error) {
    // Movement history is auxiliary; preserve the previous fail-open behavior.
    logger.debug({ error, fixtureId }, "odds_movement_history batch skipped");
  }
}

async function saveEventAndOdds(
  event: ApiEvent,
  leagueSlug: string,
  leagueIdMap: Map<string, number>,
  requestedMarkets: SupportedOddsMarket[] = DEFAULT_MARKETS,
): Promise<number> {
  logger.info({ eventId: event.id, home: event.home, away: event.away, leagueSlug, leagueIdMapKeys: Array.from(leagueIdMap.keys()) }, "RADAR: saveEventAndOdds called");
  const leagueId = leagueIdMap.get(leagueSlug);
  logger.info({ leagueSlug, leagueIdFound: leagueId }, "RADAR: leagueId lookup result");
  if (!leagueId) {
    logger.warn({ leagueSlug }, "RADAR: No league_id found for league — skipping fixture upsert");
  } else {
    // 1. Upsert fixture to Supabase — termasuk skor bila event sudah selesai
    const resolvedHomeGoals =
      event.home_goals != null ? Number(event.home_goals) :
      event.scores?.home != null ? Number(event.scores.home) :
      event.result?.home != null ? Number(event.result.home) : null;

    const resolvedAwayGoals =
      event.away_goals != null ? Number(event.away_goals) :
      event.scores?.away != null ? Number(event.scores.away) :
      event.result?.away != null ? Number(event.result.away) : null;

    const resolvedHomeHT =
      event.home_goals_ht != null ? Number(event.home_goals_ht) :
      event.scores?.home_ht != null ? Number(event.scores.home_ht) : null;

    const resolvedAwayHT =
      event.away_goals_ht != null ? Number(event.away_goals_ht) :
      event.scores?.away_ht != null ? Number(event.scores.away_ht) : null;

    const seasonYear = event.date ? new Date(event.date).getFullYear() : new Date().getFullYear();
    logger.info({ seasonYear, eventDate: event.date }, "RADAR: Derived season year from fixture date");

    const fixturePayload = {
      fixture_id: event.id,
      league_id: leagueId,
      league_name: leagueSlug,
      home_team_name: event.home,
      away_team_name: event.away,
      fixture_date: event.date,
      status_short: event.status,
      status_long: event.status,
      season: seasonYear,
      /* Skor disimpan ketika tersedia dari API */
      ...(resolvedHomeGoals !== null && { home_goals: resolvedHomeGoals }),
      ...(resolvedAwayGoals !== null && { away_goals: resolvedAwayGoals }),
      ...(resolvedHomeHT !== null && { home_goals_ht: resolvedHomeHT }),
      ...(resolvedAwayHT !== null && { away_goals_ht: resolvedAwayHT }),
      last_updated: new Date().toISOString(),
    };
    logger.info({ fixturePayload }, "RADAR: Attempting fixture upsert");
    const { error: fixtureErr } = await supabase
      .from("fixtures")
      .upsert(fixturePayload, { onConflict: "fixture_id" });
    if (fixtureErr) {
      logger.error({ error: fixtureErr, errorMessage: fixtureErr.message, errorDetails: fixtureErr.details, eventId: event.id }, "RADAR: Supabase fixture upsert ERROR");
    } else {
      logger.info({ eventId: event.id }, "RADAR: Fixture upsert SUCCESS");
    }
  }

  if (!event.bookmakers) return 0;

  // 2. Collect all odds rows for this event before touching Supabase.
  const capturedAt = new Date().toISOString();
  const oddsPayloads: Array<Record<string, unknown>> = [];
  const movementPayloads: Array<{ bookmaker: string; market: ApiMarket; row: Record<string, unknown> }> = [];
  const enabledMarkets = new Set(requestedMarkets);
  for (const [bookmaker, markets] of Object.entries(event.bookmakers)) {
    for (const market of markets) {
      const marketClass = classifyOddsMarket(market.name);
      if (!marketClass || !enabledMarkets.has(marketClass)) continue;
      // Save all alternate lines. The live schema has no dedicated line
      // column, so keep the provider line in odds_draw and include it in the
      // market_type identity (e.g. "Alternate Totals 2.5").
      for (const odds of market.odds) {
        const line = Number(odds.hdp);
        const hasLine = Number.isFinite(line);
        const storedMarketType = hasLine ? `${market.name} ${line}` : market.name;
        const odds1 =
          marketClass === "Totals" ? odds.over :
          marketClass === "BTTS" ? odds.yes :
          odds.home;
        const odds2 =
          marketClass === "Totals" ? odds.under :
          marketClass === "BTTS" ? odds.no :
          odds.away;
        const oddsDraw =
          marketClass === "ML" || marketClass === "HT"
            ? odds.draw
            : hasLine
              ? line
              : null;
        if (!Number.isFinite(Number(odds1)) && !Number.isFinite(Number(odds2)) && !Number.isFinite(Number(oddsDraw))) continue;
        const storedMarket: ApiMarket = { ...market, name: storedMarketType, odds: [odds] };
        oddsPayloads.push({
          match_id: String(event.id),
          home_team: event.home,
          away_team: event.away,
          commence_time: event.date,
          bookmaker,
          market_type: storedMarketType,
          // Generic slots: ML/HT = home/draw/away, Totals = over/under/line,
          // BTTS = yes/no, AH = home/away/line.
          odds_1: odds1 != null ? parseFloat(String(odds1)) : null,
          odds_2: odds2 != null ? parseFloat(String(odds2)) : null,
          odds_draw: oddsDraw != null ? parseFloat(String(oddsDraw)) : null,
          captured_at: capturedAt,
        });
        const movementRow = buildOddsMovementRow(event.id, bookmaker, storedMarket, capturedAt);
        if (movementRow) movementPayloads.push({ bookmaker, market: storedMarket, row: movementRow });
      }
    }
  }
  if (oddsPayloads.length === 0) return 0;

  // The live database has no unique constraint for odds_history. Preserve the
  // existing latest-row update behavior, but reduce reads to one query and
  // insert all new market rows in one batch.
  const { data: existingOddsRows, error: existingOddsError } = await supabase
    .from("odds_history")
    .select("id, match_id, bookmaker, market_type, captured_at")
    .eq("match_id", String(event.id))
    .order("captured_at", { ascending: false });
  if (existingOddsError) {
    logger.error({ error: existingOddsError, eventId: event.id }, "RADAR: Existing odds lookup ERROR");
  }

  const existingByKey = new Map<string, Record<string, unknown>>();
  for (const row of (existingOddsRows ?? []) as Array<Record<string, unknown>>) {
    const key = `${String(row.bookmaker)}::${String(row.market_type)}`;
    if (!existingByKey.has(key)) existingByKey.set(key, row);
  }
  const rowsToInsert: Array<Record<string, unknown>> = [];
  const rowsToUpdate: Array<{ id: unknown; payload: Record<string, unknown> }> = [];
  for (const payload of oddsPayloads) {
    const key = `${String(payload.bookmaker)}::${String(payload.market_type)}`;
    const existing = existingByKey.get(key);
    if (existing?.id != null) rowsToUpdate.push({ id: existing.id, payload });
    else rowsToInsert.push(payload);
  }

  if (rowsToInsert.length > 0) {
    const { error } = await supabase.from("odds_history").insert(rowsToInsert);
    if (error) logger.error({ error, eventId: event.id, count: rowsToInsert.length }, "RADAR: Odds batch insert ERROR");
  }
  if (rowsToUpdate.length > 0) {
    const updateResults = await Promise.all(rowsToUpdate.map(({ id, payload }) =>
      supabase.from("odds_history").update(payload).eq("id", id),
    ));
    const updateError = updateResults.find((result) => result.error)?.error;
    if (updateError) logger.error({ error: updateError, eventId: event.id }, "RADAR: Odds batch update ERROR");
  }
  logger.info({ eventId: event.id, inserted: rowsToInsert.length, updated: rowsToUpdate.length }, "RADAR: Odds batch saved");

  // One read + one insert for all movement snapshots belonging to this event.
  await saveOddsMovementBatch(event.id, movementPayloads);
  return oddsPayloads.length;
}

export interface SyncCoverageState {
  /** Event dengan snapshot lengkap lebih muda dari TTL refresh. */
  freshIds: Set<number>;
  /** Kapan terakhir event punya baris odds apa pun (dalam jendela lihat-balik). */
  lastCapturedAtById: Map<number, number>;
}

/**
 * Urutan pengambilan odds saat slot sync terbatas (audit cakupan
 * 8 Des 2026). Sebelumnya semua event tak-segar diurutkan murni dari
 * kick-off terdekat, sehingga pada hari padat satu liga (16 laga
 * Championship dalam 4 hari) refresh event jauh bisa memakan slot
 * event yang BELUM PERNAH ter-cover. Kini:
 *   1. event ≤24 jam menuju kick-off lebih dulu (paling mendesak);
 *   2. di dalam tingkat urgensi yang sama, yang belum pernah
 *      ter-cover mendahului sekadar refresh;
 *   3. lalu kick-off terdekat.
 * Event yang masih segar (freshIds) dikeluarkan.
 */
export function orderEventsForSync<T extends { id: number; date: string }>(
  events: T[],
  state: SyncCoverageState,
  now: number = Date.now(),
): T[] {
  const dayMs = 24 * 60 * 60 * 1000;
  return events
    .filter((e) => !state.freshIds.has(e.id))
    .slice()
    .sort((a, b) => {
      const aTime = new Date(a.date).getTime();
      const bTime = new Date(b.date).getTime();
      const aUrgent = aTime - now <= dayMs ? 0 : 1;
      const bUrgent = bTime - now <= dayMs ? 0 : 1;
      if (aUrgent !== bUrgent) return aUrgent - bUrgent;
      const aNever = state.lastCapturedAtById.has(a.id) ? 1 : 0;
      const bNever = state.lastCapturedAtById.has(b.id) ? 1 : 0;
      if (aNever !== bNever) return aNever - bNever;
      return aTime - bTime;
    });
}

async function getAlreadySyncedEventIds(
  eventIds: number[],
  requestedBookmakers: string[],
  requestedMarkets: SupportedOddsMarket[] = DEFAULT_MARKETS,
): Promise<SyncCoverageState> {
  if (eventIds.length === 0) return { freshIds: new Set(), lastCapturedAtById: new Map() };
  const data: Array<{
    match_id: string;
    bookmaker: string | null;
    market_type: string | null;
    captured_at: string | null;
  }> = [];
  /* Saring di database, bukan setelah semua baris diunduh. Untuk 140 event,
   * seluruh riwayat odds bisa puluhan ribu baris; yang relevan hanya baris
   * dalam jendela lihat-balik cakupan (14 hari) — cukup untuk membedakan
   * "belum pernah ter-cover" dari "pernah, kini basi", tanpa mengunduh
   * seluruh sejarah. Tanpa filter ini, sync menghabiskan puluhan
   * round-trip PostgREST sebelum satu pun odds diambil. */
  const freshCutoffIso = new Date(
    Date.now() - SYNC_COVERAGE_LOOKBACK_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  for (let from = 0; ; from += SUPABASE_PAGE_SIZE) {
    const { data: page, error } = await supabase
      .from("odds_history")
      .select("match_id, bookmaker, market_type, captured_at")
      .in("match_id", eventIds.map((id) => String(id)))
      .gte("captured_at", freshCutoffIso)
      .order("match_id", { ascending: true })
      .order("bookmaker", { ascending: true })
      .order("market_type", { ascending: true })
      .order("captured_at", { ascending: true })
      .range(from, from + SUPABASE_PAGE_SIZE - 1);
    if (error) {
      logger.error({ error }, "Failed to fetch already synced odds");
      return { freshIds: new Set(), lastCapturedAtById: new Map() };
    }
    const rows = (page ?? []) as typeof data;
    data.push(...rows);
    if (rows.length < SUPABASE_PAGE_SIZE) break;
  }
  const configured = new Set(requestedBookmakers.map(normalizeBookmakerName).filter(Boolean));
  const freshCutoff = Date.now() - ODDS_REFRESH_HOURS * 60 * 60 * 1000;
  const marketsByEventAndBookmaker = new Map<string, Set<SupportedOddsMarket>>();
  const lastCapturedAtById = new Map<number, number>();
  for (const row of data ?? []) {
    const eventId = Number(row.match_id);
    if (!Number.isFinite(eventId)) continue;
    if (!row.captured_at) continue;
    const capturedAt = new Date(row.captured_at).getTime();
    if (Number.isFinite(capturedAt)) {
      const prev = lastCapturedAtById.get(eventId) ?? 0;
      if (capturedAt > prev) lastCapturedAtById.set(eventId, capturedAt);
    }
    if (capturedAt < freshCutoff) continue;
    const marketClass = classifyOddsMarket(row.market_type);
    if (!marketClass) continue;
    const key = `${eventId}::${normalizeBookmakerName(String(row.bookmaker))}`;
    if (!marketsByEventAndBookmaker.has(key)) marketsByEventAndBookmaker.set(key, new Set());
    marketsByEventAndBookmaker.get(key)!.add(marketClass);
  }

  const requiredMarkets = new Set(requestedMarkets);
  // A fixture is considered fresh only when a configured bookmaker has a
  // fresh snapshot for every configured market class. This also re-fetches a
  // fixture after the admin enables a market that was not in the old sync.
  const freshIds = new Set(
    eventIds.filter((eventId) =>
      Array.from(configured).some((bookmaker) => {
        const classes = marketsByEventAndBookmaker.get(`${eventId}::${bookmaker}`);
        return classes && Array.from(requiredMarkets).every((market) => classes.has(market));
      }),
    ),
  );
  return { freshIds, lastCapturedAtById };
}

/**
 * Menyimpan JADWAL lebih dulu, tanpa menunggu odds.
 *
 * Sebelumnya baris `fixtures` hanya lahir sebagai efek samping
 * `saveEventAndOdds`, dan loop odds diurutkan dari kick-off terdekat lalu
 * berhenti saat anggaran waktu habis. Akibat yang terlihat di produksi:
 * fixture baru hanya tersimpan 2–3 hari ke depan (Oktober: rata-rata lead
 * 2,4 hari), padahal Juni–Agustus pernah 70–92 hari. Jadwalnya tidak dihapus;
 * ia tidak pernah ditulis lagi.
 *
 * Satu permintaan `/events` per liga sudah cukup untuk restore itu, dan
 * upsert massal jauh lebih murah daripada satu permintaan odds per event.
 */
/* Cache jadwal per liga untuk satu siklus sync: pass jadwal dan pass odds
 * memakai daftar event yang sama, jadi `/events` tidak diunduh dua kali. */
const leagueEventsCache = new Map<string, { events: ApiEvent[]; at: number }>();
const scheduleSavedAt = new Map<string, number>();
const LEAGUE_EVENTS_CACHE_MS = 90_000;

async function ensureScheduleSaved(
  events: ApiEvent[],
  leagueSlug: string,
  leagueIdMap: Map<string, number>,
): Promise<number> {
  if (events.length === 0) return 0;
  const last = scheduleSavedAt.get(leagueSlug) ?? 0;
  if (Date.now() - last < LEAGUE_EVENTS_CACHE_MS) return 0;
  const upserted = await saveScheduleFixtures(events, leagueSlug, leagueIdMap);
  scheduleSavedAt.set(leagueSlug, Date.now());
  return upserted;
}

async function saveScheduleFixtures(
  events: ApiEvent[],
  leagueSlug: string,
  leagueIdMap: Map<string, number>,
): Promise<number> {
  const leagueId = leagueIdMap.get(leagueSlug);
  if (!leagueId || events.length === 0) return 0;

  const now = new Date();
  const payloads = events
    /* Hanya kick-off yang belum lewat. Event in-play sudah ditangani
     * `saveEventAndOdds` yang membawa skor; menulis ulang status "pending"
     * di sini bisa menimpa status akhir pertandingan. */
    .filter((event) => isScheduleCandidate(event.date, now, 0))
    .map((event) => ({
      fixture_id: event.id,
      league_id: leagueId,
      league_name: leagueSlug,
      home_team_name: event.home,
      away_team_name: event.away,
      fixture_date: event.date,
      status_short: event.status,
      status_long: event.status,
      season: new Date(event.date).getUTCFullYear(),
      last_updated: now.toISOString(),
    }));
  if (payloads.length === 0) return 0;

  let upserted = 0;
  for (const chunk of chunkItems(payloads, 500)) {
    const { error } = await supabase
      .from("fixtures")
      .upsert(chunk, { onConflict: "fixture_id" });
    if (error) {
      logger.error(
        { error, league: leagueSlug, count: chunk.length },
        "RADAR: Jadwal fixtures gagal disimpan",
      );
      continue;
    }
    upserted += chunk.length;
  }

  logger.info(
    { league: leagueSlug, candidates: payloads.length, upserted },
    "RADAR: Jadwal fixtures disimpan lebih dulu",
  );
  return upserted;
}

/**
 * Odds untuk sampai 10 event dalam SATU permintaan (`/v3/odds/multi`).
 *
 * Satu event = satu permintaan adalah penyebab utama sync lambat: 40 event
 * berarti 40 round-trip HTTP plus jeda 300 ms. Dengan batch 10, cukup 4.
 */
export async function fetchEventsOddsMulti(
  eventIds: number[],
  apiKey: string,
  bookmakers: string,
  requestedMarkets: SupportedOddsMarket[] = DEFAULT_MARKETS,
): Promise<Map<number, ApiEvent>> {
  const ids = eventIds.slice(0, ODDS_MULTI_BATCH_SIZE);
  if (ids.length === 0) return new Map();

  const params = new URLSearchParams({
    apiKey,
    eventIds: ids.join(","),
    bookmakers,
  });
  const marketNames = providerMarketNames(requestedMarkets);
  if (marketNames.length > 0) params.set("markets", marketNames.join(","));
  const url = `${BASE_URL}/odds/multi?${params}`;
  logger.info({ eventCount: ids.length, bookmakers }, "RADAR: Fetching batch odds");
  const data = await apiGet<unknown>(url, `odds-multi:${ids.length}`);

  /* Penyedia bisa membalas array langsung, atau membungkusnya. Bentuk yang
   * tidak dikenali TIDAK boleh dianggap "tidak ada odds" — kalau dianggap
   * begitu, seluruh batch hilang tanpa jejak. Lempar error supaya pemanggil
   * fallback ke satu-per-satu. */
  const raw = data as Record<string, unknown> | ApiEvent[] | null;
  let list: ApiEvent[];
  if (Array.isArray(raw)) {
    list = raw as ApiEvent[];
  } else if (raw && Array.isArray((raw as Record<string, unknown>).data)) {
    list = (raw as Record<string, unknown>).data as ApiEvent[];
  } else if (raw && Array.isArray((raw as Record<string, unknown>).events)) {
    list = (raw as Record<string, unknown>).events as ApiEvent[];
  } else if (raw && typeof raw === "object" && "id" in (raw as Record<string, unknown>)) {
    list = [raw as unknown as ApiEvent];
  } else {
    throw new Error("Bentuk respons /odds/multi tidak dikenali");
  }

  const byId = new Map<number, ApiEvent>();
  for (const event of list) {
    const id = Number((event as ApiEvent | undefined)?.id);
    if (Number.isFinite(id)) byId.set(id, event);
  }

  /* Array berisi data tetapi tidak satu pun id-nya cocok = bentuk respons
   * berubah. Perlakukan sebagai kegagalan, bukan "belum ada odds". */
  if (list.length > 0 && byId.size === 0) {
    throw new Error("Respons /odds/multi tidak memuat id event yang diminta");
  }
  return byId;
}

export async function fetchAndSaveLeagueOdds(
  league: LeagueConfig,
  apiKey: string,
  bookmakers: string,
  leagueIdMap: Map<string, number>,
  options: { maxEvents?: number; upcomingWindowDays?: number; markets?: SupportedOddsMarket[]; deadlineAt?: number } = {},
): Promise<{
  league: string;
  saved: number;
  skipped: boolean;
  errors: number;
  eventsFetched: number;
  oddsFetched: number;
  rateLimitedSeconds?: number;
  fixturesUpserted: number;
}> {
  const { maxEvents, upcomingWindowDays = UPCOMING_WINDOW_DAYS } = options;
  const requestedMarkets = options.markets ?? DEFAULT_MARKETS;
  let saved = 0;
  let errors = 0;
  let eventsFetched = 0;
  let oddsFetched = 0;
  let fixturesUpserted = 0;
  let rateLimitedSeconds = 0;

  try {
    logger.info({ league: league.slug, bookmakers }, "RADAR: Fetching events for league");
    const events = await fetchLeagueEvents(league.slug, apiKey);
    eventsFetched = events.length;

    if (events.length === 0) {
      logger.info({ league: league.slug }, "No pending events — skipping");
      return { league: league.slug, saved: 0, skipped: true, errors: 0, eventsFetched: 0, oddsFetched: 0, fixturesUpserted: 0 };
    }

    /* Jadwal disimpan lebih dulu — bahkan untuk event yang odds-nya belum
     * dibuka bandar. Ini yang memulihkan tampilan beberapa minggu ke depan. */
    try {
      fixturesUpserted = await ensureScheduleSaved(events, league.slug, leagueIdMap);
    } catch (err) {
      logger.error({ err, league: league.slug }, "RADAR: Gagal menyimpan jadwal fixtures");
    }

    const now = Date.now();
    const windowEnd = now + upcomingWindowDays * 24 * 60 * 60 * 1000;
    const upcomingEvents = events.filter((e) => {
      const eventTime = new Date(e.date).getTime();
      return Number.isFinite(eventTime) && eventTime >= now && eventTime <= windowEnd;
    });
    const allIds = upcomingEvents.map((e) => e.id);
    const requestedBookmakers = bookmakers.split(",").map((name) => name.trim()).filter(Boolean);
    const syncState = await getAlreadySyncedEventIds(allIds, requestedBookmakers, options.markets);
    const alreadySynced = syncState.freshIds;
    let toFetch = orderEventsForSync(upcomingEvents, syncState);

    if (maxEvents != null && maxEvents > 0) {
      toFetch = toFetch.slice(0, maxEvents);
    }

    logger.info(
      { league: league.slug, total: events.length, alreadySynced: alreadySynced.size, toFetch: toFetch.length },
      "Events found",
    );

    /* Odds diambil per batch 10 event. Bila batch gagal (bukan rate limit),
     * fallback ke satu per satu supaya satu event bermasalah tidak
     * menggugurkan sembilan lainnya. */
    const deadlineReached = (): boolean =>
      options.deadlineAt != null && Date.now() >= options.deadlineAt;

    let stop = false;
    for (const batch of chunkItems(toFetch, ODDS_MULTI_BATCH_SIZE)) {
      if (stop) break;
      if (deadlineReached()) {
        logger.warn(
          { league: league.slug, deadlineAt: options.deadlineAt },
          "RADAR: Deadline reached mid-league — stopping event fetch",
        );
        break;
      }

      let oddsById: Map<number, ApiEvent> | null = null;
      try {
        oddsById = await fetchEventsOddsMulti(batch.map((e) => e.id), apiKey, bookmakers, requestedMarkets);
      } catch (err) {
        if (err instanceof RateLimitError) {
          rateLimitedSeconds = err.retryAfterSeconds;
          logger.warn({ retryAfter: rateLimitedSeconds, saved }, "Rate limited on batch odds — returning partial league result");
          break;
        }
        logger.warn(
          { err, league: league.slug, count: batch.length },
          "RADAR: Batch odds gagal — fallback satu per satu",
        );
      }

      for (const event of batch) {
        if (deadlineReached()) break;
        try {
          let withOdds = oddsById?.get(event.id);
          if (!withOdds) {
            if (oddsById) {
              /* Batch berhasil, tetapi event ini belum punya harga — normal
               * untuk pertandingan yang bandarnya belum membuka pasar. */
              continue;
            }
            await new Promise((r) => setTimeout(r, 300));
            withOdds = await fetchEventOdds(event.id, apiKey, bookmakers, requestedMarkets);
          }
          const savedRows = await saveEventAndOdds(withOdds, league.slug, leagueIdMap, requestedMarkets);
          if (savedRows > 0) {
            saved++;
            oddsFetched++;
          }
        } catch (err) {
          if (err instanceof RateLimitError) {
            rateLimitedSeconds = err.retryAfterSeconds;
            logger.warn({ retryAfter: rateLimitedSeconds, saved }, "Rate limited — returning partial league result for retry");
            stop = true;
            break;
          }
          errors++;
          logger.error({ err, eventId: event.id }, "Failed to fetch/save odds for event");
        }
      }

      if (!stop) await new Promise((r) => setTimeout(r, 300));
    }
  } catch (err) {
    if (err instanceof RateLimitError) {
      rateLimitedSeconds = err.retryAfterSeconds;
      logger.warn({ retryAfter: rateLimitedSeconds }, "Rate limited on league events fetch");
    }
    else {
      logger.error({ err, league: league.slug }, "Failed to process league");
      errors++;
    }
  }

  logger.info({ league: league.slug, saved, errors, rateLimitedSeconds }, "League sync attempt done");
  return {
    league: league.slug,
    saved,
    skipped: false,
    errors,
    eventsFetched,
    oddsFetched,
    fixturesUpserted,
    ...(rateLimitedSeconds > 0 && { rateLimitedSeconds }),
  };
}

/**
 * Hasil satu putaran `fetchAndSaveAllLeagues`.
 *
 * Dulu fungsi ini `Promise<void>`, sehingga pemanggil HTTP tidak punya cara
 * mengetahui apa yang terjadi dan harus menjawab lebih dulu ("fire-and-forget").
 * Di serverless pola itu berbahaya: setelah respons dikirim, instance boleh
 * dibekukan, dan baris `sync_runs` tertinggal `running`. Dengan mengembalikan
 * ringkasan, pemanggil bisa **menunggu** pekerjaan selesai lalu menjawabnya.
 */
export interface AllLeaguesSyncOutcome {
  status: "completed" | "partial" | "failed" | "skipped";
  /** Alasan dilewati; tidak ada bila `status` bukan `skipped`. */
  reason?: "already-running" | "no-api-key" | "no-active-leagues" | "rate-limited";
  leagues: string[];
  eventsFetched: number;
  eventsInserted: number;
  oddsFetched: number;
  errors: number;
  /** Baris `fixtures` (jadwal) yang di-upsert pada pass pertama. */
  fixturesUpserted?: number;
  rateLimitedSeconds: number;
  errorMessage: string;
  durationMs: number;
}

export async function fetchAndSaveAllLeagues(
  leagues: LeagueConfig[] = DEFAULT_LEAGUES,
  bookmakers?: string,
  scanDays?: number,
): Promise<AllLeaguesSyncOutcome> {
  const startedAt = Date.now();
  const skipped = (
    reason: NonNullable<AllLeaguesSyncOutcome["reason"]>,
    errorMessage = "",
  ): AllLeaguesSyncOutcome => ({
    status: "skipped",
    reason,
    leagues: leagues.map((l) => l.slug),
    eventsFetched: 0,
    eventsInserted: 0,
    oddsFetched: 0,
    errors: 0,
    rateLimitedSeconds: 0,
    errorMessage,
    durationMs: Date.now() - startedAt,
  });

  if (syncRunning) {
    logger.warn("Sync already running — skipping");
    return skipped("already-running");
  }
  const apiKey = process.env["ODDS_API_KEY"];
  logger.info({ apiKeyPresent: !!apiKey }, "RADAR: ODDS_API_KEY check");
  if (!apiKey) {
    logger.error("ODDS_API_KEY is not set — skipping odds fetch");
    return skipped("no-api-key");
  }

  syncRunning = true;
  // Daftar bookmaker: argumen eksplisit > scheduler_config > default.
  const effectiveBookmakers = bookmakers?.trim()
    ? bookmakers.trim()
    : await getConfiguredBookmakers();
  // Semua pekerjaan berhenti sebelum titik ini supaya finishSyncRun tetap
  // sempat berjalan di dalam batas 60 detik fungsi Vercel.
  const deadlineAt = Date.now() + getSyncTimeBudgetMs();
  const upcomingWindowDays = normalizeScanDays(scanDays ?? await getConfiguredScanDays());
  const markets = await getConfiguredMarkets();
  logger.info(
    { leagueCount: leagues.length, markets, effectiveBookmakers, deadlineAt },
    "RADAR: Starting odds sync — checking active leagues",
  );

  let activeSlugs: Set<string> = new Set();
  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt++) {
    try {
      activeSlugs = await fetchActiveLeagueSlugs(apiKey);
      break;
    } catch (err) {
      if (!(err instanceof RateLimitError)) {
        syncRunning = false;
        throw err;
      }
      rateLimitWait: {
        const waitSeconds = Math.min(
          Math.max(1, err.retryAfterSeconds),
          MAX_RATE_LIMIT_BACKOFF_SECONDS,
        );
        logger.warn(
          { attempt: attempt + 1, retryAfterSeconds: err.retryAfterSeconds, waitSeconds },
          "RADAR: Rate limited fetching active leagues — backing off",
        );
        if (attempt >= MAX_RATE_LIMIT_RETRIES) {
          syncRunning = false;
          logger.warn("RADAR: Active league fetch permanently skipped for this sync run");
          return skipped("rate-limited", "Daftar liga aktif gagal diambil karena rate limit");
        }
        // Jangan tidur melewati batas waktu — Vercel mematikan proses di 60 detik.
        if (Date.now() + waitSeconds * 1000 >= deadlineAt) {
          syncRunning = false;
          logger.warn("RADAR: Rate-limit backoff would exceed the time budget — sync skipped this cycle");
          return skipped("rate-limited", "Backoff rate limit melewati anggaran waktu");
        }
        await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
      }
    }
  }

  logger.info({ activeCount: activeSlugs.size, activeSlugs: Array.from(activeSlugs) }, "RADAR: Active leagues fetched from API");

  const leaguesToSync = leagues.filter((l) => activeSlugs.has(l.slug));
  const offSeason = leagues.filter((l) => !activeSlugs.has(l.slug)).map((l) => l.name);

  if (offSeason.length > 0) {
    logger.info({ offSeason }, "Leagues off-season — skipping");
  }

  if (leaguesToSync.length === 0) {
    syncRunning = false;
    logger.info("RADAR: No active leagues to sync right now — will retry next cycle");
    return skipped("no-active-leagues");
  }

  // Start tracking this sync run
  const syncRunId = await startSyncRun(leaguesToSync.map((l) => l.slug));
  let totalEventsFetched = 0;
  let totalEventsInserted = 0;
  let totalOddsFetched = 0;
  let totalErrors = 0;
  let totalFixturesUpserted = 0;
  let rateLimitedSeconds = 0;
  let status: "completed" | "partial" | "failed" = "completed";
  let errorMessage = "";
  const retriedLeagues: string[] = [];
  const permanentlySkippedLeagues: string[] = [];

  // Build league_id map from Supabase
  let leagueIdMap: Map<string, number>;
  try {
    const { data: leaguesData, error: leaguesErr } = await supabase
      .from("leagues")
      .select("id, name, slug")
      .eq("is_active", true);
    if (leaguesErr) {
      logger.error({ error: leaguesErr }, "RADAR: ERROR loading leagues from Supabase");
    }
    logger.info({ leaguesDataCount: leaguesData?.length ?? 0, leaguesData: leaguesData ?? [] }, "RADAR: leagues table query result");
    leagueIdMap = new Map((leaguesData ?? []).map((l) => [l.slug ?? l.name, l.id]));
    logger.info({ leagueIdMapSize: leagueIdMap.size, leagueIdMapEntries: Array.from(leagueIdMap.entries()) }, "RADAR: League ID map loaded");
  } catch (err) {
    logger.warn({ err }, "RADAR: Failed to load league ID map — using empty map");
    leagueIdMap = new Map();
  }

  // finishSyncRun wajib berjalan di semua jalur — baris sync_runs yang
  // tertinggal "running" itulah yang tampil "Berjalan" selamanya di panel.
  try {
    /* PASS 1 — JADWAL. Ini yang paling penting dan paling murah: satu-dua
     * permintaan `/events` per liga, lalu satu upsert massal. Dijalankan untuk
     * semua liga SEBELUM anggaran waktu dipakai odds, supaya jadwal berbulan-
     * bulan ke depan tetap masuk walaupun kuota odds habis. */
    for (const league of leaguesToSync) {
      if (Date.now() >= deadlineAt) {
        logger.warn({ league: league.slug }, "RADAR: Anggaran habis sebelum jadwal liga ini — jadwal menyusul");
        break;
      }
      try {
        const events = await fetchLeagueEvents(league.slug, apiKey);
        /* Jangan menambah totalEventsFetched di sini: pass odds di bawah juga
         * menghitung jumlah event yang sama, dan angka ganda di panel
         * membuat "140 event" berubah jadi "280" tanpa alasan. */
        const upserted = await ensureScheduleSaved(events, league.slug, leagueIdMap);
        totalFixturesUpserted += upserted;
        logger.info(
          { league: league.slug, events: events.length, fixturesUpserted: upserted },
          "RADAR: Jadwal liga diproses",
        );
      } catch (err) {
        if (err instanceof RateLimitError) {
          rateLimitedSeconds = Math.max(rateLimitedSeconds, err.retryAfterSeconds);
          logger.warn({ retryAfter: err.retryAfterSeconds }, "RADAR: Rate limited saat mengambil jadwal — sisa liga dilewati");
          break;
        }
        totalErrors++;
        logger.error({ err, league: league.slug }, "RADAR: Gagal mengambil jadwal liga");
      }
    }

    let remainingSlots = MAX_EVENTS_PER_SYNC;
    for (const league of leaguesToSync) {
      if (remainingSlots <= 0) {
        logger.info({ maxEvents: MAX_EVENTS_PER_SYNC }, "RADAR: Reached per-sync event cap — pausing until next cycle");
        status = "partial";
        break;
      }
      if (Date.now() >= deadlineAt) {
        logger.warn({ league: league.slug, deadlineAt }, "RADAR: Time budget exhausted — stopping sync before Vercel cutoff");
        status = "partial";
        if (errorMessage.length > 0) errorMessage += "; ";
        errorMessage += `Batas waktu tercapai — sisa liga dijadwalkan ulang (${league.slug} dkk)`;
        break;
      }

      let leagueSaved = 0;
      let leagueOddsFetched = 0;
      let leagueErrors = 0;
      let leagueEventsFetched = 0;
      let leagueRateLimitedSeconds = 0;
      let leagueCompleted = false;

      for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt++) {
        logger.info({ league: league.slug, remainingSlots, attempt: attempt + 1 }, "RADAR: Processing league");
        let result;
        try {
          result = await fetchAndSaveLeagueOdds(league, apiKey, effectiveBookmakers, leagueIdMap, {
            maxEvents: remainingSlots,
            upcomingWindowDays,
            markets,
            deadlineAt,
          });
        } catch (err) {
          status = "failed";
          errorMessage = err instanceof Error ? err.message : "Unknown error";
          logger.error({ err, league: league.slug }, "RADAR: Sync failed");
          break;
        }

        if (attempt === 0) leagueEventsFetched = result.eventsFetched;
        leagueSaved += result.saved;
        leagueOddsFetched += result.oddsFetched;
        leagueErrors += result.errors;

        if (!result.rateLimitedSeconds) {
          leagueCompleted = true;
          break;
        }

        leagueRateLimitedSeconds = result.rateLimitedSeconds;
        rateLimitedSeconds = Math.max(rateLimitedSeconds, leagueRateLimitedSeconds);
        if (attempt >= MAX_RATE_LIMIT_RETRIES) {
          status = "partial";
          permanentlySkippedLeagues.push(league.slug);
          logger.warn(
            { league: league.slug, retryAfterSeconds: leagueRateLimitedSeconds },
            "RADAR: League permanently skipped after rate-limit retries",
          );
          break;
        }

        if (!retriedLeagues.includes(league.slug)) retriedLeagues.push(league.slug);
        const waitSeconds = Math.min(
          Math.max(1, leagueRateLimitedSeconds),
          MAX_RATE_LIMIT_BACKOFF_SECONDS,
        );
        logger.warn(
          { league: league.slug, attempt: attempt + 1, retryAfterSeconds: leagueRateLimitedSeconds, waitSeconds },
          "RADAR: Backing off before retrying league",
        );
        if (Date.now() + waitSeconds * 1000 >= deadlineAt) {
          status = "partial";
          if (errorMessage.length > 0) errorMessage += "; ";
          errorMessage += `Backoff rate-limit melewati batas waktu — ${league.slug} ditunda`;
          logger.warn({ league: league.slug, waitSeconds }, "RADAR: Backoff would exceed time budget — deferring league");
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
      }

      totalEventsFetched += leagueEventsFetched;
      totalEventsInserted += leagueSaved;
      totalOddsFetched += leagueOddsFetched;
      totalErrors += leagueErrors;
      remainingSlots -= leagueSaved;

      // One absolute stats update per league, rather than a read/update during
      // and after every league.
      await updateSyncRunStats(syncRunId, {
        events_fetched: totalEventsFetched,
        events_inserted: totalEventsInserted,
        odds_fetched: totalOddsFetched,
        errors: totalErrors,
      });

      if (!leagueCompleted && status === "failed") break;
      await new Promise((r) => setTimeout(r, 500));
    }

    if (permanentlySkippedLeagues.length > 0) {
      const rateLimitNote = `Rate-limit retried leagues: ${retriedLeagues.join(", ") || "none"}; permanently skipped: ${permanentlySkippedLeagues.join(", ")}`;
      errorMessage = errorMessage.length > 0 ? `${errorMessage}; ${rateLimitNote}` : rateLimitNote;
    } else if (retriedLeagues.length > 0) {
      const rateLimitNote = `Rate-limit retried leagues: ${retriedLeagues.join(", ")}; all retries recovered`;
      errorMessage = errorMessage.length > 0 ? `${errorMessage}; ${rateLimitNote}` : rateLimitNote;
    }
  } catch (err) {
    status = "failed";
    errorMessage = err instanceof Error ? err.message : String(err);
    logger.error({ err }, "RADAR: Sync failed unexpectedly");
  } finally {
    await finishSyncRun(syncRunId, status, {
      events_fetched: totalEventsFetched,
      events_inserted: totalEventsInserted,
      odds_fetched: totalOddsFetched,
      errors: totalErrors,
      rate_limited_seconds: rateLimitedSeconds,
      error_message: errorMessage,
    });

    syncRunning = false;
    logger.info(
      { status, totalEventsFetched, totalEventsInserted, totalOddsFetched, totalErrors },
      "RADAR: All leagues odds sync complete",
    );
  }

  return {
    status,
    leagues: leaguesToSync.map((l) => l.slug),
    eventsFetched: totalEventsFetched,
    eventsInserted: totalEventsInserted,
    oddsFetched: totalOddsFetched,
    errors: totalErrors,
    fixturesUpserted: totalFixturesUpserted,
    rateLimitedSeconds,
    errorMessage,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Refresh only the provider events used by a bet slip. This is deliberately
 * separate from the scheduled league sync: the user needs a point-in-time
 * odds check immediately before placing a bet, even when the normal 6-hour
 * sync TTL has not expired yet.
 */
export async function refreshOddsForFixtures(fixtureIds: number[]): Promise<{
  requested: number;
  refreshed: number;
  failed: number;
  skipped: number;
  rateLimited: number;
  missingOdds: number;
  fixtures: OddsRefreshFixtureResult[];
}> {
  const uniqueIds = Array.from(new Set(fixtureIds.filter((id) => Number.isFinite(id)))).slice(0, 20);
  const summary: {
    requested: number;
    refreshed: number;
    failed: number;
    skipped: number;
    rateLimited: number;
    missingOdds: number;
    fixtures: OddsRefreshFixtureResult[];
  } = { requested: uniqueIds.length, refreshed: 0, failed: 0, skipped: 0, rateLimited: 0, missingOdds: 0, fixtures: [] };
  if (uniqueIds.length === 0) return summary;

  const apiKey = process.env["ODDS_API_KEY"];
  if (!apiKey) {
    throw new Error("ODDS_API_KEY is not configured");
  }

  const { data: fixtures, error: fixturesError } = await supabase
    .from("fixtures")
    .select("fixture_id, league_name, fixture_date")
    .in("fixture_id", uniqueIds)
    .gt("fixture_date", new Date().toISOString());
  if (fixturesError) throw fixturesError;

  const { data: leagues } = await supabase
    .from("leagues")
    .select("id, slug, name")
    .eq("is_active", true);
  const leagueIdMap = new Map(
    (leagues ?? []).map((league) => [String(league.slug ?? league.name), Number(league.id)]),
  );
  const fixtureById = new Map((fixtures ?? []).map((fixture) => [Number(fixture.fixture_id), fixture]));

  // Readiness is a point-in-time bet check. When several legs are selected,
  // spend the provider request budget on the nearest upcoming kickoff first.
  const orderedFixtureIds = uniqueIds.slice().sort((a, b) => {
    const aDate = new Date(String(fixtureById.get(a)?.fixture_date ?? "")).getTime();
    const bDate = new Date(String(fixtureById.get(b)?.fixture_date ?? "")).getTime();
    return (Number.isFinite(aDate) ? aDate : Number.POSITIVE_INFINITY)
      - (Number.isFinite(bDate) ? bDate : Number.POSITIVE_INFINITY);
  });
  // Satu pembacaan config untuk seluruh batch refresh — bukan per fixture.
  const refreshBookmakers = await getConfiguredBookmakers();

  for (const fixtureId of orderedFixtureIds) {
    const fixture = fixtureById.get(fixtureId);
    if (!fixture) {
      summary.skipped++;
      summary.fixtures.push({ fixtureId, status: "skipped" });
      continue;
    }
    try {
      const event = await fetchEventOdds(fixtureId, apiKey, refreshBookmakers);
      const savedRows = await saveEventAndOdds(event, String(fixture.league_name ?? ""), leagueIdMap);
      if (savedRows === 0) {
        summary.missingOdds++;
        summary.fixtures.push({ fixtureId, status: "missing_odds" });
      } else {
        summary.refreshed++;
        summary.fixtures.push({ fixtureId, status: "refreshed" });
      }
    } catch (error) {
      if (error instanceof RateLimitError) {
        summary.rateLimited++;
        summary.fixtures.push({
          fixtureId,
          status: "rate_limited",
          retryAfterSeconds: error.retryAfterSeconds,
        });
        lastOddsRefreshState = {
          lastRateLimitedAt: new Date().toISOString(),
          retryAfterSeconds: error.retryAfterSeconds,
          fixtureIds: Array.from(new Set([...lastOddsRefreshState.fixtureIds, fixtureId])).slice(-50),
        };
        logger.warn({ error, fixtureId, retryAfterSeconds: error.retryAfterSeconds }, "[ODDS-READINESS] Rate limited while refreshing fixture odds");
      } else {
        summary.failed++;
        const errorMessage = error instanceof Error ? error.message : "Unknown odds refresh failure";
        summary.fixtures.push({ fixtureId, status: "failed", errorMessage });
        logger.warn({ error, fixtureId }, "[ODDS-READINESS] Failed to refresh fixture odds");
      }
    }
  }

  logger.info(summary, "[ODDS-READINESS] Fixture odds refresh complete");
  return summary;
}
