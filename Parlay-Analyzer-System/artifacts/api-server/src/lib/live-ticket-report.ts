/**
 * Laporan tiket live (Fase B blueprint): bukti dari snapshot Tiket Hari
 * Ini yang BENAR-BENAR tercatat dan ter-settle di tabel `parlays` —
 * bukan backtest gudang, bukan simulasi.
 *
 * Tiga varian resmi (Utama/Booster/Jackpot) dilaporkan terpisah karena
 * profil risikonya memang dirancang berbeda; menggabungkannya akan
 * menyembunyikan varian mana yang bekerja. Tiket legacy ("AI Batch
 * Parlay" dsb.) hanya dihitung jumlahnya, tidak dicampur ke statistik
 * varian — komposernya sudah dimatikan (PR #62).
 *
 * Kejujuran sampel: di bawah MIN_SETTLED_FOR_CLAIMS tiket settled,
 * angka hit-rate/ROI bersifat deskriptif dan DILABELI sampel kecil.
 * ROI memakai taruhan satuan per tiket settled: menang membayar odds
 * gabungan efektif (leg push dihitung odds 1), kalah membayar 0,
 * tiket serba-push membayar 1 (refund).
 */

import { PHASE3_TARGET_SETTLED } from "./ledger-report";
import { marketKeyForLabel } from "./llm-ledger";
import { marketKeyForFriendlyLabel } from "./quant/market-label";

export const LIVE_VARIANTS = ["Utama", "Booster", "Jackpot"] as const;
export type LiveVariant = (typeof LIVE_VARIANTS)[number];

/** Di bawah ini, hit-rate/ROI hanya deskriptif — bukan klaim keunggulan. */
export const MIN_SETTLED_FOR_CLAIMS = 10;

export interface LiveTicketRow {
  id: string;
  parlay_name: string | null;
  status: string | null;
  win_probability: number | string | null;
  created_at: string | null;
  /** 'sent'/'manual' = resmi; 'send_failed'/'not_configured' = tercatat
   * tapi tidak pernah diterima pemilik → dikeluarkan dari statistik.
   * null = baris warisan (dulu hanya dicatat saat terkirim). */
  delivery_status?: string | null;
}

export interface LiveTicketLegRow {
  parlay_id: string;
  odds: number | string | null;
  result: string | null;
  /** Kick-off fixture leg ini (ISO), untuk uji pencatatan terlambat. */
  kickoffAt?: string | null;
  /** Untuk tanda tangan anti-duplikat (fixture + label pasar leg). */
  fixtureId?: number | string | null;
  marketLabel?: string | null;
}

export interface LedgerProgressInput {
  settled: number;
  withClose: number;
}

export interface VariantSlice {
  variant: LiveVariant;
  recorded: number;
  active: number;
  won: number;
  lost: number;
  pushed: number;
  settled: number;
  /** won / settled; null bila belum ada yang settled. */
  hitRate: number | null;
  /** Rata-rata probabilitas gabungan yang dijanjikan saat tiket dicatat. */
  avgPromisedProb: number | null;
  /** hitRate − avgPromisedProb pada tiket settled; null bila tak terdefinisi. */
  calibrationGap: number | null;
  /** ROI taruhan satuan atas tiket settled; null bila belum ada. */
  roi: number | null;
  legsTotal: number;
  legsSettled: number;
  legHitRate: number | null;
  sampleSufficient: boolean;
}

export interface LiveTicketReport {
  generatedFrom: { recordedTickets: number; legacyTickets: number; lateRecordedTickets: number; duplicateTickets: number; undeliveredTickets: number };
  variants: VariantSlice[];
  ledger: { settled: number; target: number; pct: number; withClose: number };
  verdict: string;
}

const SETTLED_LEG_RESULTS = new Set(["WIN", "LOSS", "PUSH", "HALF_WIN", "HALF_LOSS"]);
const HIT_LEG_RESULTS = new Set(["WIN", "HALF_WIN"]);

export function variantOfTicketName(name: string | null): LiveVariant | null {
  if (!name) return null;
  for (const variant of LIVE_VARIANTS) {
    if (name.startsWith(`Tiket ${variant}`)) return variant;
  }
  return null;
}

function num(value: number | string | null): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Odds gabungan efektif: leg push menyusut jadi 1, sisanya apa adanya. */
function effectiveCombinedOdds(legs: LiveTicketLegRow[]): number | null {
  if (legs.length === 0) return null;
  let product = 1;
  for (const leg of legs) {
    if (leg.result === "PUSH") continue;
    const odds = num(leg.odds);
    if (odds == null || odds <= 0) return null;
    product *= odds;
  }
  return product;
}

function buildSlice(
  variant: LiveVariant,
  tickets: LiveTicketRow[],
  legsByTicket: Map<string, LiveTicketLegRow[]>,
): VariantSlice {
  let won = 0;
  let lost = 0;
  let pushed = 0;
  let active = 0;
  let promisedSum = 0;
  let promisedCount = 0;
  let payoutSum = 0;
  let legsTotal = 0;
  let legsSettled = 0;
  let legsHit = 0;

  for (const ticket of tickets) {
    const legs = legsByTicket.get(ticket.id) ?? [];
    legsTotal += legs.length;
    for (const leg of legs) {
      if (leg.result && SETTLED_LEG_RESULTS.has(leg.result)) {
        legsSettled += 1;
        if (HIT_LEG_RESULTS.has(leg.result)) legsHit += 1;
      }
    }
    const status = (ticket.status ?? "").toLowerCase();
    if (status === "won") won += 1;
    else if (status === "lost") lost += 1;
    else if (status === "settled") pushed += 1;
    else active += 1;

    const isSettled = status === "won" || status === "lost" || status === "settled";
    if (!isSettled) continue;
    const promised = num(ticket.win_probability);
    if (promised != null) {
      promisedSum += promised;
      promisedCount += 1;
    }
    if (status === "won") payoutSum += effectiveCombinedOdds(legs) ?? 0;
    else if (status === "settled") payoutSum += 1;
  }

  const settled = won + lost + pushed;
  const hitRate = settled > 0 ? won / settled : null;
  const avgPromisedProb = promisedCount > 0 ? promisedSum / promisedCount : null;
  return {
    variant,
    recorded: tickets.length,
    active,
    won,
    lost,
    pushed,
    settled,
    hitRate,
    avgPromisedProb,
    calibrationGap: hitRate != null && avgPromisedProb != null ? hitRate - avgPromisedProb : null,
    roi: settled > 0 ? payoutSum / settled - 1 : null,
    legsTotal,
    legsSettled,
    legHitRate: legsSettled > 0 ? legsHit / legsSettled : null,
    sampleSufficient: settled >= MIN_SETTLED_FOR_CLAIMS,
  };
}

export interface SelectedLiveTickets {
  byVariant: Map<LiveVariant, LiveTicketRow[]>;
  legsByTicket: Map<string, LiveTicketLegRow[]>;
  legacyTickets: number;
  lateRecordedTickets: number;
  duplicateTickets: number;
  undeliveredTickets: number;
}

/**
 * Penyaring tiket yang layak jadi bukti: varian resmi saja, bukan
 * tercemar look-ahead, bukan duplikat komposisi. Dipakai bersama oleh
 * laporan live dan backtest kontrafaktual agar keduanya selalu
 * menilai himpunan tiket yang sama persis.
 */
export function selectLiveReportTickets(
  tickets: LiveTicketRow[],
  legs: LiveTicketLegRow[],
): SelectedLiveTickets {
  const legsByTicket = new Map<string, LiveTicketLegRow[]>();
  for (const leg of legs) {
    const list = legsByTicket.get(leg.parlay_id);
    if (list) list.push(leg);
    else legsByTicket.set(leg.parlay_id, [leg]);
  }

  /*
   * Tiket tercemar look-ahead: dicatat SETELAH salah satu leg-nya
   * kick-off (kasus nyata 23 Nov 2026 — tiket "hari ini" berisi laga
   * 20–22 Nov yang sudah selesai karena komposer belum berpagar
   * waktu). Tiket seperti itu tidak sah sebagai bukti live: dikeluarkan
   * dari statistik varian dan dilaporkan jumlahnya secara terbuka,
   * tidak dihapus dan tidak disembunyikan.
   */
  const isLateRecorded = (ticket: LiveTicketRow): boolean => {
    if (!ticket.created_at) return false;
    const recordedAt = new Date(ticket.created_at).getTime();
    if (!Number.isFinite(recordedAt)) return false;
    return (legsByTicket.get(ticket.id) ?? []).some((leg) => {
      if (!leg.kickoffAt) return false;
      const kickoff = new Date(leg.kickoffAt).getTime();
      return Number.isFinite(kickoff) && kickoff <= recordedAt;
    });
  };

  /*
   * Tiket duplikat: komposisi identik (varian + himpunan fixture:pasar)
   * yang tercatat lebih dari sekali. Perekam seharusnya menolaknya,
   * tetapi bug label ramah (parser Inggris tidak memahami label
   * Indonesia) membuat tiket yang sama tercatat ulang tiap putaran
   * notifikasi hingga 27 Nov 2026 — satu kekalahan Jackpot terhitung
   * 4–5 kali. Baris DB tidak dihapus (P7); laporan menghitung hanya
   * pencatatan PERTAMA per tanda tangan dan melaporkan jumlah
   * duplikatnya secara terbuka, sama seperti tiket look-ahead.
   */
  const ticketSignatureOf = (ticket: LiveTicketRow, variant: LiveVariant): string | null => {
    const legs = legsByTicket.get(ticket.id) ?? [];
    if (legs.length === 0) return null;
    const parts: string[] = [];
    for (const leg of legs) {
      if (leg.fixtureId == null) return null;
      const key = marketKeyForFriendlyLabel(leg.marketLabel) ?? marketKeyForLabel(leg.marketLabel);
      parts.push(`${leg.fixtureId}:${key ?? (leg.marketLabel ?? "?").trim().toLowerCase()}`);
    }
    return `${variant}|${parts.sort().join(",")}`;
  };

  const byVariant = new Map<LiveVariant, LiveTicketRow[]>();
  let legacyTickets = 0;
  let lateRecordedTickets = 0;
  let duplicateTickets = 0;
  let undeliveredTickets = 0;
  const seenSignatures = new Set<string>();
  const chronological = tickets.slice().sort((a, b) =>
    String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")));
  for (const ticket of chronological) {
    const variant = variantOfTicketName(ticket.parlay_name);
    if (!variant) {
      legacyTickets += 1;
      continue;
    }
    /* Tiket tercatat tapi tidak pernah terkirim ke pemilik (Telegram
     * gagal/belum dikonfigurasi) bukan rekomendasi yang benar-benar
     * diterima siapa pun — dikeluarkan dari statistik, dihitung
     * terbuka. null/'sent'/'manual' tetap terhitung. */
    const delivery = (ticket.delivery_status ?? "").toLowerCase();
    if (delivery === "send_failed" || delivery === "not_configured") {
      undeliveredTickets += 1;
      continue;
    }
    if (isLateRecorded(ticket)) {
      lateRecordedTickets += 1;
      continue;
    }
    const signature = ticketSignatureOf(ticket, variant);
    if (signature) {
      if (seenSignatures.has(signature)) {
        duplicateTickets += 1;
        continue;
      }
      seenSignatures.add(signature);
    }
    const list = byVariant.get(variant);
    if (list) list.push(ticket);
    else byVariant.set(variant, [ticket]);
  }
  return { byVariant, legsByTicket, legacyTickets, lateRecordedTickets, duplicateTickets, undeliveredTickets };
}

export function buildLiveTicketReport(
  tickets: LiveTicketRow[],
  legs: LiveTicketLegRow[],
  ledger: LedgerProgressInput,
): LiveTicketReport {
  const { byVariant, legsByTicket, legacyTickets, lateRecordedTickets, duplicateTickets, undeliveredTickets } =
    selectLiveReportTickets(tickets, legs);

  const variants = LIVE_VARIANTS.map((variant) =>
    buildSlice(variant, byVariant.get(variant) ?? [], legsByTicket),
  );
  const totalSettled = variants.reduce((acc, v) => acc + v.settled, 0);
  const totalActive = variants.reduce((acc, v) => acc + v.active, 0);

  let verdict: string;
  if (lateRecordedTickets > 0 && variants.every((v) => v.recorded === 0)) {
    verdict = `${lateRecordedTickets} tiket tercatat SETELAH laga di dalamnya kick-off (tercemar look-ahead) dan dikeluarkan dari laporan — bukan bukti live yang sah. Catat ulang tiket dari menu Tiket Hari Ini; komposer kini menolak pertandingan yang sudah dimulai.`;
  } else if (totalSettled === 0) {
    verdict = totalActive > 0
      ? `${totalActive} tiket live tercatat dan masih berjalan — belum ada yang settled, jadi belum ada bukti menang/kalah. Laporan ini terisi sendiri begitu cron settle berjalan.`
      : "Belum ada tiket live yang tercatat. Catat lewat menu Tiket Hari Ini agar bukti live mulai terkumpul.";
  } else if (totalSettled < MIN_SETTLED_FOR_CLAIMS) {
    verdict = `Baru ${totalSettled} tiket live settled — sampel kecil, angka di bawah ini deskriptif dan belum membuktikan apa-apa. Gerbang klaim: ${MIN_SETTLED_FOR_CLAIMS} tiket settled per laporan.`;
  } else {
    verdict = `${totalSettled} tiket live settled. Bandingkan hit-rate aktual terhadap probabilitas yang dijanjikan (selisih kalibrasi) sebelum memercayai varian mana pun.`;
  }

  if (duplicateTickets > 0) {
    verdict += ` ${duplicateTickets} tiket duplikat (komposisi identik tercatat berulang) dikeluarkan dari statistik — hanya pencatatan pertama yang dihitung; baris aslinya tetap tersimpan di basis data.`;
  }
  if (undeliveredTickets > 0) {
    verdict += ` ${undeliveredTickets} tiket tercatat tetapi tidak terkirim ke Telegram (gagal kirim/belum terkonfigurasi) dikeluarkan dari statistik — tiket itu tidak pernah diterima pemilik; snapshotnya tetap tersimpan dan ter-settle sebagai jejak.`;
  }

  return {
    generatedFrom: {
      recordedTickets: variants.reduce((acc, v) => acc + v.recorded, 0),
      legacyTickets,
      lateRecordedTickets,
      duplicateTickets,
      undeliveredTickets,
    },
    variants,
    ledger: {
      settled: ledger.settled,
      target: PHASE3_TARGET_SETTLED,
      pct: Math.min(100, Math.round((ledger.settled / PHASE3_TARGET_SETTLED) * 100)),
      withClose: ledger.withClose,
    },
    verdict,
  };
}
