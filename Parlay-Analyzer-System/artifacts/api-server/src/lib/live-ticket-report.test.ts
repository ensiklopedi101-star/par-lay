import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildLiveTicketReport,
  variantOfTicketName,
  type LiveTicketLegRow,
  type LiveTicketRow,
} from "./live-ticket-report";

const ticket = (
  id: string,
  name: string,
  status: string,
  winProb: number | null,
): LiveTicketRow => ({ id, parlay_name: name, status, win_probability: winProb, created_at: "2026-11-23T04:23:43Z" });

const leg = (parlay_id: string, odds: number, result: string | null): LiveTicketLegRow => ({
  parlay_id,
  odds,
  result,
});

test("nama tiket dipetakan ke varian; legacy tidak termasuk", () => {
  assert.equal(variantOfTicketName("Tiket Utama — 23/11/2026"), "Utama");
  assert.equal(variantOfTicketName("Tiket Jackpot — 23/11/2026"), "Jackpot");
  assert.equal(variantOfTicketName("AI Batch Parlay — 17/11/2026"), null);
  assert.equal(variantOfTicketName(null), null);
});

test("hit-rate, ROI satuan, dan selisih kalibrasi dihitung dari tiket settled saja", () => {
  const tickets: LiveTicketRow[] = [
    ticket("a", "Tiket Utama — 1/11/2026", "won", 0.10),
    ticket("b", "Tiket Utama — 2/11/2026", "lost", 0.20),
    ticket("c", "Tiket Utama — 3/11/2026", "active", 0.15),
  ];
  const legs: LiveTicketLegRow[] = [
    leg("a", 2.0, "WIN"), leg("a", 2.0, "WIN"), // gabungan 4.0
    leg("b", 1.5, "WIN"), leg("b", 1.5, "LOSS"),
    leg("c", 1.8, null),
  ];
  const report = buildLiveTicketReport(tickets, legs, { settled: 258, withClose: 0 });
  const utama = report.variants.find((v) => v.variant === "Utama")!;
  assert.equal(utama.recorded, 3);
  assert.equal(utama.active, 1);
  assert.equal(utama.settled, 2);
  assert.equal(utama.hitRate, 0.5);
  // payout: menang 4.0 + kalah 0 → ROI = 4/2 - 1 = +100%
  assert.equal(utama.roi, 1.0);
  // janji rata-rata tiket settled = (0.10+0.20)/2 = 0.15; aktual 0.5
  assert.ok(Math.abs((utama.avgPromisedProb ?? 0) - 0.15) < 1e-9);
  assert.ok(Math.abs((utama.calibrationGap ?? 0) - 0.35) < 1e-9);
  assert.equal(utama.sampleSufficient, false);
  assert.equal(utama.legHitRate, 0.75); // 3 hit dari 4 leg settled
  assert.equal(report.ledger.target, 300);
  assert.equal(report.ledger.pct, 86);
});

test("tiket serba-push membayar refund (ROI dihitung payout 1)", () => {
  const tickets: LiveTicketRow[] = [ticket("p", "Tiket Booster — 1/11/2026", "settled", 0.3)];
  const legs: LiveTicketLegRow[] = [leg("p", 2.0, "PUSH"), leg("p", 2.0, "PUSH")];
  const report = buildLiveTicketReport(tickets, legs, { settled: 0, withClose: 0 });
  const booster = report.variants.find((v) => v.variant === "Booster")!;
  assert.equal(booster.pushed, 1);
  assert.equal(booster.roi, 0);
  assert.equal(booster.hitRate, 0);
});

test("belum ada tiket settled → verdict menyatakan belum ada bukti, bukan nol persen", () => {
  const tickets: LiveTicketRow[] = [ticket("x", "Tiket Utama — 23/11/2026", "active", 0.1351)];
  const report = buildLiveTicketReport(tickets, [leg("x", 1.9, null)], { settled: 12, withClose: 0 });
  const utama = report.variants.find((v) => v.variant === "Utama")!;
  assert.equal(utama.hitRate, null);
  assert.equal(utama.roi, null);
  assert.match(report.verdict, /belum ada yang settled/);
  assert.equal(report.generatedFrom.legacyTickets, 0);
});

test("tiket yang dicatat setelah kick-off leg-nya dibuang dari statistik dan dilaporkan terbuka", () => {
  /* Kasus produksi 23 Nov 2026: tiket tercatat 23 Nov berisi laga
   * 20–22 Nov yang sudah selesai — tercemar look-ahead. */
  const tickets: LiveTicketRow[] = [
    ticket("late", "Tiket Utama — 23/11/2026", "lost", 0.1351),
    ticket("late2", "Tiket Booster — 23/11/2026", "active", 0.1386),
  ];
  const legs: LiveTicketLegRow[] = [
    { parlay_id: "late", odds: 1.9, result: "LOSS", kickoffAt: "2026-11-20T19:45:00Z" },
    { parlay_id: "late2", odds: 1.9, result: null, kickoffAt: "2026-11-21T12:30:00Z" },
  ];
  const report = buildLiveTicketReport(tickets, legs, { settled: 0, withClose: 0 });
  const utama = report.variants.find((v) => v.variant === "Utama")!;
  assert.equal(report.generatedFrom.lateRecordedTickets, 2);
  assert.equal(utama.recorded, 0, "tiket tercemar tidak dihitung sebagai tercatat");
  assert.equal(utama.settled, 0, "kekalahan tiket tercemar tidak masuk hit-rate");
  assert.match(report.verdict, /look-ahead/);
});

test("tiket tidak terkirim (send_failed/not_configured) dikeluarkan dari statistik dan dilaporkan terbuka", () => {
  const sent = ticket("s1", "Tiket Utama — 8/12/2026", "won", 0.14);
  (sent as LiveTicketRow).delivery_status = "sent";
  const failed = ticket("f1", "Tiket Utama — 8/12/2026", "lost", 0.14);
  (failed as LiveTicketRow).delivery_status = "send_failed";
  const unconfigured = ticket("u9", "Tiket Booster — 8/12/2026", "lost", 0.15);
  (unconfigured as LiveTicketRow).delivery_status = "not_configured";
  const legacyNoStatus = ticket("n1", "Tiket Jackpot — 1/12/2026", "lost", 0.03);
  const legs: LiveTicketLegRow[] = [
    { parlay_id: "s1", odds: 5.0, result: "WIN", fixtureId: 21, marketLabel: "Over 2.5 Gol" },
    { parlay_id: "f1", odds: 5.0, result: "LOSS", fixtureId: 22, marketLabel: "Over 2.5 Gol" },
    { parlay_id: "u9", odds: 5.0, result: "LOSS", fixtureId: 23, marketLabel: "Over 2.5 Gol" },
    { parlay_id: "n1", odds: 20.0, result: "LOSS", fixtureId: 24, marketLabel: "Over 2.5 Gol" },
  ];
  const report = buildLiveTicketReport([sent, failed, unconfigured, legacyNoStatus], legs, { settled: 0, withClose: 0 });
  assert.equal(report.generatedFrom.undeliveredTickets, 2);
  const utama = report.variants.find((v) => v.variant === "Utama")!;
  assert.equal(utama.recorded, 1, "hanya tiket terkirim yang resmi");
  assert.equal(utama.won, 1);
  const jackpot = report.variants.find((v) => v.variant === "Jackpot")!;
  assert.equal(jackpot.recorded, 1, "baris warisan tanpa status tetap terhitung");
  assert.match(report.verdict, /tidak terkirim ke Telegram/);
});

test("tiket legacy dihitung terpisah dan tidak mengotori varian", () => {
  const tickets: LiveTicketRow[] = [
    ticket("l1", "AI Batch Parlay — 17/11/2026", "lost", 0.38),
    ticket("u1", "Tiket Utama — 23/11/2026", "active", 0.13),
  ];
  const report = buildLiveTicketReport(tickets, [], { settled: 0, withClose: 0 });
  assert.equal(report.generatedFrom.legacyTickets, 1);
  assert.equal(report.generatedFrom.recordedTickets, 1);
});

test("tiket duplikat (komposisi identik, label ramah) dikeluarkan dari statistik", () => {
  const first = ticket("d1", "Tiket Jackpot — 27/11/2026", "lost", 0.03);
  const dupe = { ...ticket("d2", "Tiket Jackpot — 27/11/2026", "lost", 0.03), created_at: "2026-11-27T08:00:14Z" };
  const other = ticket("d3", "Tiket Jackpot — 27/11/2026", "won", 0.03);
  const legs: LiveTicketLegRow[] = [
    { parlay_id: "d1", odds: 2.0, result: "LOSS", fixtureId: 11, marketLabel: "Asian Handicap — Tim Tamu +1.5" },
    { parlay_id: "d1", odds: 2.0, result: "WIN", fixtureId: 12, marketLabel: "Over 2.5 Gol" },
    { parlay_id: "d2", odds: 2.0, result: "LOSS", fixtureId: 11, marketLabel: "Asian Handicap — Tim Tamu +1.5" },
    { parlay_id: "d2", odds: 2.0, result: "WIN", fixtureId: 12, marketLabel: "Over 2.5 Gol" },
    { parlay_id: "d3", odds: 2.0, result: "WIN", fixtureId: 13, marketLabel: "Menang — Tuan Rumah (1X2)" },
  ];
  /* Sengaja diacak: pencatatan pertama yang dipertahankan walau urutan acak. */
  const report = buildLiveTicketReport([dupe, other, first], legs, { settled: 0, withClose: 0 });
  const jackpot = report.variants.find((v) => v.variant === "Jackpot")!;
  assert.equal(report.generatedFrom.duplicateTickets, 1);
  assert.equal(jackpot.recorded, 2);
  assert.equal(jackpot.settled, 2);
  assert.equal(jackpot.lost, 1);
  assert.equal(jackpot.won, 1);
});
