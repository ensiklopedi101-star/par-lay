import { test } from "node:test";
import assert from "node:assert/strict";
import { orderEventsForSync, type SyncCoverageState } from "./odds-fetcher";

/**
 * Audit cakupan 8 Des 2026: pada hari padat satu liga, slot sync
 * terbatas tidak boleh dimakan refresh event jauh sementara ada
 * event yang belum pernah ter-cover sama sekali.
 */
const NOW = new Date("2026-12-08T06:00:00Z").getTime();
const ev = (id: number, hoursFromNow: number) => ({
  id,
  date: new Date(NOW + hoursFromNow * 3_600_000).toISOString(),
});

test("event segar dikeluarkan dari antrean fetch", () => {
  const state: SyncCoverageState = { freshIds: new Set([1]), lastCapturedAtById: new Map([[1, NOW]]) };
  const ordered = orderEventsForSync([ev(1, 5), ev(2, 5)], state, NOW);
  assert.deepEqual(ordered.map((e) => e.id), [2]);
});

test("yang belum pernah ter-cover mendahului refresh pada urgensi sama", () => {
  const state: SyncCoverageState = {
    freshIds: new Set(),
    lastCapturedAtById: new Map([[1, NOW - 3 * 3_600_000]]), // pernah, kini basi
  };
  const ordered = orderEventsForSync([ev(1, 30), ev(2, 30)], state, NOW);
  assert.deepEqual(ordered.map((e) => e.id), [2, 1], "event baru (id 2) harus didahulukan dari refresh (id 1)");
});

test("kick-off ≤24 jam adalah tingkat urgensi tertinggi", () => {
  const state: SyncCoverageState = {
    freshIds: new Set(),
    lastCapturedAtById: new Map([[1, NOW - 3 * 3_600_000]]),
  };
  // id 1: refresh, kick-off 100 jam lagi. id 2: belum pernah, 100 jam. id 3: refresh, 10 jam lagi.
  const ordered = orderEventsForSync([ev(1, 100), ev(2, 100), ev(3, 10)], state, NOW);
  assert.equal(ordered[0]!.id, 3, "yang kick-off 10 jam lagi didahulukan walau hanya refresh");
  assert.deepEqual(ordered.slice(1).map((e) => e.id), [2, 1]);
});

test("di dalam tingkat yang sama: kick-off terdekat lebih dulu", () => {
  const state: SyncCoverageState = { freshIds: new Set(), lastCapturedAtById: new Map() };
  const ordered = orderEventsForSync([ev(1, 50), ev(2, 30), ev(3, 40)], state, NOW);
  assert.deepEqual(ordered.map((e) => e.id), [2, 3, 1]);
});
