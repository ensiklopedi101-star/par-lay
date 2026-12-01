/**
 * Loader backtest kontrafaktual: tiket varian resmi yang sudah
 * settled dinilai ulang dengan probabilitas sistem baru (fair pasar
 * murni per leg dari ledger prediction_selections; close_fair_prob
 * diutamakan sebagai estimasi kebenaran terbaik, selain itu
 * p_market_fair). Penyaringan tiket (varian resmi, anti look-ahead,
 * anti duplikat) memakai persis penyaring laporan live agar kedua
 * laporan menilai himpunan yang sama.
 */

import { supabase } from "../lib/supabase-client";
import { logger } from "../lib/logger";
import {
  selectLiveReportTickets,
  type LiveTicketLegRow,
  type LiveTicketRow,
} from "../lib/live-ticket-report";
import {
  buildTicketCounterfactual,
  type CounterfactualTicketInput,
  type TicketCounterfactualReport,
} from "../lib/ticket-counterfactual";
import { marketKeyForFriendlyLabel } from "../lib/quant/market-label";
import { marketKeyForLabel } from "../lib/llm-ledger";

const PAGE = 1000;

interface RawLeg extends LiveTicketLegRow {
  fixture_id?: number | string | null;
  market?: string | null;
  selection?: string | null;
  probability?: number | string | null;
}

let cached: { at: number; value: TicketCounterfactualReport } | null = null;
const CACHE_TTL_MS = 10 * 60 * 1000;

async function loadAll<T>(table: string, columns: string, orderBy: string): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .order(orderBy, { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`Gagal membaca ${table}: ${error.message}`);
    const page = (data ?? []) as unknown as T[];
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return rows;
}

export async function getTicketCounterfactual(force = false): Promise<TicketCounterfactualReport> {
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;
  if (!supabase) throw new Error("Supabase client not initialised");

  const tickets = await loadAll<LiveTicketRow>("parlays", "id, parlay_name, status, win_probability, created_at", "created_at");
  const ticketIds = tickets.map((t) => t.id);

  const rawLegs: RawLeg[] = [];
  for (let i = 0; i < ticketIds.length; i += 200) {
    const { data, error } = await supabase
      .from("parlay_legs")
      .select("parlay_id, odds, result, fixture_id, market, selection, probability")
      .in("parlay_id", ticketIds.slice(i, i + 200));
    if (error) throw new Error(`Gagal membaca parlay_legs: ${error.message}`);
    rawLegs.push(...((data ?? []) as unknown as RawLeg[]));
  }

  const fixtureIds = [...new Set(rawLegs.map((l) => Number(l.fixture_id)).filter(Number.isFinite))];
  const kickoffByFixture = new Map<number, string | null>();
  for (let i = 0; i < fixtureIds.length; i += 200) {
    const { data, error } = await supabase
      .from("fixtures")
      .select("fixture_id, fixture_date")
      .in("fixture_id", fixtureIds.slice(i, i + 200));
    if (error) throw new Error(`Gagal membaca fixtures: ${error.message}`);
    for (const f of (data ?? []) as Array<{ fixture_id: number; fixture_date: string | null }>) {
      kickoffByFixture.set(Number(f.fixture_id), f.fixture_date ?? null);
    }
  }

  const liveLegs: LiveTicketLegRow[] = rawLegs.map((leg) => ({
    parlay_id: leg.parlay_id,
    odds: leg.odds,
    result: leg.result,
    fixtureId: leg.fixture_id ?? null,
    marketLabel: leg.selection ?? leg.market ?? null,
    kickoffAt: leg.fixture_id != null ? (kickoffByFixture.get(Number(leg.fixture_id)) ?? null) : null,
  }));
  const selected = selectLiveReportTickets(tickets, liveLegs);
  const keptIds = new Set<string>();
  for (const list of selected.byVariant.values()) for (const t of list) keptIds.add(t.id);

  const rawByTicket = new Map<string, RawLeg[]>();
  for (const leg of rawLegs) {
    if (!keptIds.has(leg.parlay_id)) continue;
    const list = rawByTicket.get(leg.parlay_id) ?? [];
    list.push(leg);
    rawByTicket.set(leg.parlay_id, list);
  }

  /* Fair pasar per (fixture, market_key): closing diutamakan. */
  const keptFixtureIds = [...new Set(
    [...rawByTicket.values()].flat().map((l) => Number(l.fixture_id)).filter(Number.isFinite),
  )];
  const fairByFixtureMarket = new Map<string, number>();
  for (let i = 0; i < keptFixtureIds.length; i += 50) {
    const { data, error } = await supabase
      .from("prediction_selections")
      .select("fixture_id, market_key, p_market_fair, close_fair_prob, analysed_at")
      .in("fixture_id", keptFixtureIds.slice(i, i + 50).map(String))
      .order("analysed_at", { ascending: false })
      .limit(5000);
    if (error) throw new Error(`Gagal membaca prediction_selections: ${error.message}`);
    for (const row of (data ?? []) as Array<Record<string, unknown>>) {
      const key = `${String(row["fixture_id"])}|${String(row["market_key"])}`;
      const close = row["close_fair_prob"] != null ? Number(row["close_fair_prob"]) : null;
      const fair = close ?? (row["p_market_fair"] != null ? Number(row["p_market_fair"]) : null);
      if (fair == null || !Number.isFinite(fair) || fair <= 0 || fair >= 1) continue;
      if (close != null) fairByFixtureMarket.set(key, fair);
      else if (!fairByFixtureMarket.has(key)) fairByFixtureMarket.set(key, fair);
    }
  }

  const inputs: CounterfactualTicketInput[] = [];
  for (const [variant, list] of selected.byVariant) {
    for (const ticket of list) {
      const legs = (rawByTicket.get(ticket.id) ?? []).map((leg) => {
        const label = leg.selection ?? leg.market ?? null;
        const marketKey = label
          ? (marketKeyForFriendlyLabel(label) ?? marketKeyForLabel(label))
          : null;
        return {
          result: leg.result,
          storedProb: leg.probability != null ? Number(leg.probability) : null,
          fairProb: marketKey && leg.fixture_id != null
            ? (fairByFixtureMarket.get(`${String(leg.fixture_id)}|${marketKey}`) ?? null)
            : null,
        };
      });
      inputs.push({
        id: ticket.id,
        variant,
        status: (ticket.status ?? "").toLowerCase(),
        promisedProb: ticket.win_probability != null ? Number(ticket.win_probability) : null,
        legs,
      });
    }
  }

  const value = buildTicketCounterfactual(inputs);
  cached = { at: Date.now(), value };
  logger.info(
    { evaluated: value.evaluatedTickets, actualWins: value.actualWins },
    "[TICKET-COUNTERFACTUAL] laporan dibuat",
  );
  return value;
}
