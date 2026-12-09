import { test } from "node:test";
import assert from "node:assert/strict";
import { seasonHealthStatus, summarizeMissingBlocks } from "./team-stats-health";

/**
 * Kasus produksi 8 Des 2026: Serie A 2026-27 punya 20 baris tim yang
 * diperbarui hari itu juga, tetapi 0 lengkap — dashboard lama menulis
 * "belum ada". Status harus membedakan kosong dari belum lengkap.
 */
const NOW = Date.parse("2026-12-08T12:00:00Z");
const CUTOFF = NOW - 14 * 24 * 3_600_000;

test("tanpa baris = missing; baris ada tapi 0 lengkap = incomplete", () => {
  assert.equal(
    seasonHealthStatus({ rows: 0, complete: 0, latestUpdatedAt: null, staleCutoffMs: CUTOFF }),
    "missing",
  );
  assert.equal(
    seasonHealthStatus({ rows: 20, complete: 0, latestUpdatedAt: "2026-12-08T09:40:53Z", staleCutoffMs: CUTOFF }),
    "incomplete",
    "kasus Serie A: data ada dan baru, tapi belum lengkap — bukan 'belum ada'",
  );
});

test("ada yang lengkap: segar = current, tua = stale", () => {
  assert.equal(
    seasonHealthStatus({ rows: 20, complete: 20, latestUpdatedAt: "2026-12-08T09:40:53Z", staleCutoffMs: CUTOFF }),
    "current",
  );
  assert.equal(
    seasonHealthStatus({ rows: 20, complete: 5, latestUpdatedAt: "2026-10-01T00:00:00Z", staleCutoffMs: CUTOFF }),
    "stale",
  );
});

test("ringkasan blok hilang: dihitung per tim dan diurutkan terbanyak", () => {
  const summary = summarizeMissingBlocks([
    ["stats_xg", "stats_team_form"],
    ["stats_xg"],
    ["stats_btts", "stats_xg"],
    [],
  ]);
  assert.deepEqual(summary, [
    { key: "stats_xg", teams: 3 },
    { key: "stats_btts", teams: 1 },
    { key: "stats_team_form", teams: 1 },
  ]);
});
