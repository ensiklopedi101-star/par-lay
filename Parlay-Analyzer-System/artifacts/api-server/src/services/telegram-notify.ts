/**
 * Notifikasi Telegram: susun tiket pasar-dulu dari ledger live lalu
 * kirim ke chat pemilik sistem lewat Bot API.
 *
 * Pengiriman saja (sendMessage) — tidak butuh webhook. Kredensial dari
 * env: TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID. Bila belum diset, fungsi
 * menjawab jujur "tidak terkonfigurasi" dan tidak mengirim apa pun;
 * jalur cron tidak pernah gagal karenanya.
 */
import { supabase } from "../lib/supabase-client";
import { logger } from "../lib/logger";
import { formatSingleLegsMessage } from "../lib/telegram-format";
import { buildParlayVariants, buildSingleLegPicks, type ParlayVariants, type SingleLegPicks } from "../lib/quant/market-first";
import { candidatesFromSelectionRows, type FixtureMeta, type SelectionRow } from "./parlay-candidates";
import { loadUpcomingSelectionRows } from "./upcoming-selections";
import { computeContextForCandidates } from "./context-live";
import { enrichTicketWithPriceHunt } from "./price-hunt-live";

export interface TelegramNotifyResult {
  sent: boolean;
  reason: string;
  legs?: number;
  combinedOdds?: number;
  deliveryStatus?: string;
  recorded?: string[];
}

/**
 * Status pengiriman yang disimpan bersama snapshot tiket. Pencatatan
 * tiket TIDAK lagi menempel pada keberhasilan kirim (audit 8 Des 2026):
 * tiket selalu tercatat saat tersusun, dan status ini yang menentukan
 * apakah ia terhitung resmi di laporan live ('sent'/'manual' ya;
 * 'send_failed'/'not_configured' tercatat tapi dikeluarkan & dihitung
 * terbuka) — sebelumnya tiket gagal-kirim hilang tanpa jejak.
 */
export function deliveryStatusForSend(sent: boolean, configured: boolean): string {
  if (sent) return "sent";
  return configured ? "send_failed" : "not_configured";
}

/**
 * Susun PILIHAN LEG TUNGGAL yang tampil di Telegram & panel
 * (keputusan pemilik 13 Des 2026): jalurnya berbagi loader ledger,
 * konteks jadwal, dan gerbang yang sama dengan tiket pasar-dulu —
 * yang berubah hanya keluarannya: leg satu per satu, bukan parlay jadi.
 */
export async function buildLiveSingleLegPicks(): Promise<SingleLegPicks | null> {
  if (!supabase) return null;
  let selectionRows: SelectionRow[];
  let meta: Map<number, FixtureMeta>;
  try {
    const loaded = await loadUpcomingSelectionRows(supabase);
    selectionRows = loaded.rows;
    meta = loaded.meta;
  } catch (error) {
    logger.warn({ error }, "[TELEGRAM] gagal membaca ledger");
    return null;
  }
  if (selectionRows.length === 0) return null;
  const candidates = candidatesFromSelectionRows(selectionRows, meta, { requirePassing: false });
  const contextByCandidate = await computeContextForCandidates(
    candidates.map((c) => ({ fixtureId: c.fixtureId, marketKey: c.marketKey })),
  );
  const picks = buildSingleLegPicks(candidates, { contextByCandidate });
  return picks.legs.length > 0 ? picks : null;
}

/** Susun tiket yang sama persis dengan yang tampil di panel Komposisi. */
export async function buildLiveMarketFirstTicket(): Promise<ParlayVariants | null> {
  if (!supabase) return null;
  /* Loader yang sama dengan panel: hanya laga belum kick-off, disaring
   * di query — jalur Telegram/pencatat tidak boleh menyusun tiket dari
   * pertandingan yang sudah dimulai. */
  let selectionRows: SelectionRow[];
  let meta: Map<number, FixtureMeta>;
  try {
    const loaded = await loadUpcomingSelectionRows(supabase);
    selectionRows = loaded.rows;
    meta = loaded.meta;
  } catch (error) {
    logger.warn({ error }, "[TELEGRAM] gagal membaca ledger");
    return null;
  }
  if (selectionRows.length === 0) return null;

  const candidates = candidatesFromSelectionRows(selectionRows, meta, { requirePassing: false });
  const contextByCandidate = await computeContextForCandidates(
    candidates.map((c) => ({ fixtureId: c.fixtureId, marketKey: c.marketKey })),
  );
  const variants = buildParlayVariants(candidates, { contextByCandidate });
  if (!variants.utama && !variants.booster && !variants.jackpot) return null;
  return variants;
}

export async function sendTelegramMessage(text: string): Promise<TelegramNotifyResult> {
  const token = process.env["TELEGRAM_BOT_TOKEN"];
  const chatId = process.env["TELEGRAM_CHAT_ID"];
  if (!token || !chatId) {
    return { sent: false, reason: "TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID belum diset di env server." };
  }
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      return { sent: false, reason: `Telegram menolak: HTTP ${response.status} ${detail.slice(0, 200)}` };
    }
    return { sent: true, reason: "Terkirim." };
  } catch (error) {
    return {
      sent: false,
      reason: `Tidak bisa menghubungi Telegram: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function notifyParlayViaTelegram(): Promise<TelegramNotifyResult> {
  const startedAt = new Date();
  const { recordJobRun } = await import("./job-runs");
  const picks = await buildLiveSingleLegPicks();
  if (!picks) {
    const reason = "Tidak ada leg tunggal yang lolos gerbang dari ledger saat ini.";
    await recordJobRun({
      job: "notify-parlay",
      source: "telegram-notify",
      status: "no_ticket",
      summary: { reason },
      startedAt,
    });
    return { sent: false, reason, deliveryStatus: "no_ticket" };
  }
  /* Berburu harga per leg: bungkus sebagai tiket 1-leg agar enricher
   * yang sudah teruji bisa dipakai apa adanya. */
  for (const leg of picks.legs) {
    const wrapper = {
      legs: [leg],
      combinedOdds: leg.selection.odds,
      pCombined: leg.pUsed,
      fairOdds: leg.pUsed > 0 ? 1 / leg.pUsed : Infinity,
      evVsBook: leg.pUsed * leg.selection.odds - 1,
      marginPaid: null,
      targetOdds: 0,
      targetReached: false,
      notes: [],
    };
    await enrichTicketWithPriceHunt(wrapper as never);
  }
  const configured = Boolean(process.env["TELEGRAM_BOT_TOKEN"] && process.env["TELEGRAM_CHAT_ID"]);
  const result = await sendTelegramMessage(formatSingleLegsMessage(picks));
  const deliveryStatus = deliveryStatusForSend(result.sent, configured);
  /* Catat pilihan leg sebagai baris 1-leg (MARKET_FIRST_SINGLE) apa pun
   * hasil kirimnya — catatan per leg harus tetap bisa diaudit walau
   * Telegram gagal. Parlay jadi tidak lagi dicatat/dikirim. */
  let recordedLegs: string[] = [];
  let recordError: string | null = null;
  try {
    const { recordSingleLegPicks } = await import("./ticket-recorder");
    const recorded = await recordSingleLegPicks(picks.legs, {
      deliveryStatus,
      deliveryReason: result.reason.slice(0, 300),
    });
    recordedLegs = recorded.recorded.map((r) => `${r.fixtureId}:${r.marketKey}`);
    logger.info({ recorded: recordedLegs.length, deliveryStatus }, "[TELEGRAM] Pilihan leg tunggal tercatat");
  } catch (err) {
    recordError = err instanceof Error ? err.message : String(err);
    logger.warn({ recordError }, "[TELEGRAM] Gagal mencatat leg tunggal (notifikasi sudah diproses)");
  }
  await recordJobRun({
    job: "notify-parlay",
    source: "telegram-notify",
    status: result.sent ? "sent" : deliveryStatus,
    summary: {
      reason: result.reason,
      deliveryStatus,
      mode: "single-legs",
      legs: picks.legs.length,
      recorded: recordedLegs,
      ...(recordError ? { recordError } : {}),
    },
    error: recordError,
    startedAt,
  });
  const top = picks.legs[0]!;
  return { ...result, legs: picks.legs.length, combinedOdds: top.selection.odds, deliveryStatus, recorded: recordedLegs };
}
