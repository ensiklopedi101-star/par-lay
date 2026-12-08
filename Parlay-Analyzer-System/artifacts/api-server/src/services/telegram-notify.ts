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
import { formatVariantsMessage } from "../lib/telegram-format";
import { buildParlayVariants, type ParlayVariants } from "../lib/quant/market-first";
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
  const variants = await buildLiveMarketFirstTicket();
  if (!variants) {
    const reason = "Tidak ada tiket pasar-dulu yang bisa disusun dari ledger saat ini.";
    await recordJobRun({
      job: "notify-parlay",
      source: "telegram-notify",
      status: "no_ticket",
      summary: { reason },
      startedAt,
    });
    return { sent: false, reason, deliveryStatus: "no_ticket" };
  }
  for (const ticket of [variants.utama, variants.booster, variants.jackpot]) {
    if (ticket) await enrichTicketWithPriceHunt(ticket);
  }
  const configured = Boolean(process.env["TELEGRAM_BOT_TOKEN"] && process.env["TELEGRAM_CHAT_ID"]);
  const result = await sendTelegramMessage(formatVariantsMessage(variants));
  const deliveryStatus = deliveryStatusForSend(result.sent, configured);
  /* Catat SELALU, apa pun hasil kirimnya: snapshot + status pengiriman.
   * Laporan live hanya menghitung 'sent'/'manual' sebagai tiket resmi;
   * yang gagal terkirim tetap tersimpan, ter-settle, dan dilaporkan
   * terpisah — bukan hilang. Pencatatan tidak boleh menggagalkan
   * notifikasi; kegagalannya dicatat di log + jejak run. */
  let recordedVariants: string[] = [];
  let recordError: string | null = null;
  try {
    const { recordVariantTickets } = await import("./ticket-recorder");
    const recorded = await recordVariantTickets(variants, {
      deliveryStatus,
      deliveryReason: result.reason.slice(0, 300),
    });
    recordedVariants = recorded.recorded.map((r) => r.variant);
    logger.info({ recorded: recordedVariants, deliveryStatus }, "[TELEGRAM] Tiket tercatat sebagai snapshot");
  } catch (err) {
    recordError = err instanceof Error ? err.message : String(err);
    logger.warn({ recordError }, "[TELEGRAM] Gagal mencatat tiket (notifikasi sudah diproses)");
  }
  await recordJobRun({
    job: "notify-parlay",
    source: "telegram-notify",
    status: result.sent ? "sent" : deliveryStatus,
    summary: {
      reason: result.reason,
      deliveryStatus,
      recorded: recordedVariants,
      ...(recordError ? { recordError } : {}),
    },
    error: recordError,
    startedAt,
  });
  const main = variants.utama ?? variants.booster ?? variants.jackpot!;
  return { ...result, legs: main.legs.length, combinedOdds: main.combinedOdds, deliveryStatus, recorded: recordedVariants };
}
