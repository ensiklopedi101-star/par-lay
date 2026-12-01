import assert from "node:assert/strict";
import test from "node:test";
import { buildTicketCounterfactual, type CounterfactualTicketInput } from "./ticket-counterfactual";

const ticket = (
  id: string,
  promised: number,
  fairLegs: Array<number | null>,
  status = "lost",
): CounterfactualTicketInput => ({
  id,
  variant: "Utama",
  status,
  promisedProb: promised,
  legs: fairLegs.map((fairProb, i) => ({
    result: i === 0 && status === "won" ? "WIN" : "LOSS",
    storedProb: 0.6,
    fairProb,
  })),
});

test("sistem baru yang lebih pesimistis dinilai lebih dekat saat semua tiket kalah", () => {
  const report = buildTicketCounterfactual([
    ticket("a", 0.2, [0.3, 0.5]),
    ticket("b", 0.2, [0.3, 0.5]),
    ticket("c", 0.2, [0.3, 0.5]),
  ]);
  assert.equal(report.evaluatedTickets, 3);
  assert.equal(report.actualWins, 0);
  assert.ok(Math.abs(report.overall.oldSystem.expectedWins - 0.6) < 1e-9);
  assert.ok(Math.abs(report.overall.newSystem.expectedWins - 0.45) < 1e-9);
  assert.match(report.verdict, /Yang lebih dekat ke kenyataan: sistem BARU/);
  assert.ok((report.overall.newSystem.probZeroWins ?? 0) > (report.overall.oldSystem.probZeroWins ?? 0));
  assert.equal(report.legs.total, 6);
  assert.ok(Math.abs((report.legs.avgFairProb ?? 0) - 0.4) < 1e-9);
});

test("tiket tanpa cakupan fair dihitung terbuka, bukan dinilai setengah", () => {
  const report = buildTicketCounterfactual([
    ticket("a", 0.2, [0.5, 0.5]),
    ticket("b", 0.2, [null, 0.5]),
  ]);
  assert.equal(report.evaluatedTickets, 1);
  assert.equal(report.ticketsWithoutFairCoverage, 1);
});

test("tiket berleg belum settled dilewati dan dihitung", () => {
  const incomplete = ticket("x", 0.2, [0.5, 0.5]);
  incomplete.legs[1]!.result = null;
  const report = buildTicketCounterfactual([incomplete]);
  assert.equal(report.evaluatedTickets, 0);
  assert.equal(report.skippedIncomplete, 1);
  assert.match(report.verdict, /Belum ada tiket settled/);
});

test("kemenangan aktual masuk ke kedua sistem secara setara", () => {
  const report = buildTicketCounterfactual([ticket("w", 0.25, [0.6, 0.5], "won")]);
  assert.equal(report.actualWins, 1);
  assert.ok((report.overall.newSystem.brier ?? 1) < (report.overall.oldSystem.brier ?? 1));
});
