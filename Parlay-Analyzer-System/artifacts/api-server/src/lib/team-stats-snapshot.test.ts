import assert from "node:assert/strict";
import test from "node:test";
import {
  buildSnapshotRows,
  choosePointInTimeStats,
  isoWeekKey,
  isoWeekStart,
  isSnapshotFresh,
  pickLatestSnapshotsPerTeam,
  type TeamStatsSnapshotRow,
} from "./team-stats-snapshot";

test("isoWeekKey mengikuti ISO 8601 (pekan dimulai Senin)", () => {
  assert.equal(isoWeekKey(new Date("2026-11-29T10:00:00Z")), "2026-W48"); // Minggu
  assert.equal(isoWeekKey(new Date("2026-11-30T00:00:00Z")), "2026-W49"); // Senin
  assert.equal(isoWeekKey(new Date("2026-01-01T00:00:00Z")), "2026-W01"); // Kamis
  assert.equal(isoWeekKey(new Date("2025-12-29T00:00:00Z")), "2026-W01"); // Senin akhir Des → W01 tahun berikut
  assert.equal(isoWeekStart(new Date("2026-11-29T10:00:00Z")).toISOString(), "2026-11-23T00:00:00.000Z");
});

test("buildSnapshotRows menyalin hanya 11 blok resmi + identitas pekan", () => {
  const rows = buildSnapshotRows(
    [{
      league_slug: "england-premier-league",
      season: "2026-27",
      team_name: "Arsenal",
      team_key: null,
      stats_xg: { "xG": "1.50" },
      stats_btts: null,
      kolom_asing: "tidak ikut",
    }],
    new Date("2026-11-29T02:00:00Z"),
    "weekly_cron",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.week_key, "2026-W48");
  assert.equal(rows[0]!.team_key, "arsenal");
  assert.deepEqual(rows[0]!.stats_xg, { "xG": "1.50" });
  assert.equal(rows[0]!.stats_btts, null);
  assert.equal("kolom_asing" in rows[0]!, false);
});

test("buildSnapshotRows mendedupe team_key ganda — yang updated_at terbaru menang", () => {
  const rows = buildSnapshotRows(
    [
      { league_slug: "france-ligue-1", season: "2026-27", team_name: "Paris", team_key: "paris", stats_xg: { v: "lama" }, updated_at: "2026-11-01T00:00:00Z" },
      { league_slug: "france-ligue-1", season: "2026-27", team_name: "PSG", team_key: "paris", stats_xg: { v: "baru" }, updated_at: "2026-11-20T00:00:00Z" },
      { league_slug: "france-ligue-1", season: "2026-27", team_name: "Lyon", team_key: "lyon", stats_xg: { v: "satu" } },
    ],
    new Date("2026-11-29T02:00:00Z"),
    "weekly_capture",
  );
  assert.equal(rows.length, 2);
  const paris = rows.find((r) => r.team_key === "paris");
  assert.deepEqual(paris!.stats_xg, { v: "baru" });
});

const snap = (team: string, at: string, marker: string): TeamStatsSnapshotRow => ({
  league_slug: "england-premier-league",
  season: "2026-27",
  team_name: team,
  team_key: team.toLowerCase(),
  week_key: isoWeekKey(new Date(at)),
  snapshot_at: at,
  source: marker,
});

test("pickLatestSnapshotsPerTeam tidak pernah membocorkan masa depan", () => {
  const rows = [
    snap("Arsenal", "2026-11-16T00:00:00Z", "lama"),
    snap("Arsenal", "2026-11-23T00:00:00Z", "tepat"),
    snap("Arsenal", "2026-11-30T00:00:00Z", "masa-depan"),
    snap("Chelsea", "2026-11-23T00:00:00Z", "tepat"),
  ];
  const picked = pickLatestSnapshotsPerTeam(rows, new Date("2026-11-25T12:00:00Z"));
  assert.equal(picked.size, 2);
  assert.equal(picked.get("england-premier-league|2026-27|arsenal")!.source, "tepat");
  assert.equal(picked.get("england-premier-league|2026-27|chelsea")!.source, "tepat");
});

test("choosePointInTimeStats: snapshot hanya menang bila cakupannya meyakinkan", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => i);
  const full = choosePointInTimeStats(many(140), many(142));
  assert.equal(full.provenance.source, "snapshot");
  assert.equal(full.rows.length, 140);

  const empty = choosePointInTimeStats(many(0), many(142));
  assert.equal(empty.provenance.source, "current_fallback");
  assert.match(empty.provenance.reason!, /belum ada snapshot/);

  const partial = choosePointInTimeStats(many(60), many(142));
  assert.equal(partial.provenance.source, "current_fallback");
  assert.match(partial.provenance.reason!, /belum cukup/);
});

test("kesegaran snapshot dibatasi 10 hari", () => {
  const asOf = new Date("2026-11-29T00:00:00Z");
  assert.equal(isSnapshotFresh("2026-11-23T00:00:00Z", asOf), true);
  assert.equal(isSnapshotFresh("2026-11-10T00:00:00Z", asOf), false);
  assert.equal(isSnapshotFresh("2026-12-05T00:00:00Z", asOf), false);
});
