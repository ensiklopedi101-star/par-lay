import { test } from "node:test";
import assert from "node:assert/strict";
import { assessTeamStatsQuality } from "../services/ai-analysis";
import {
  buildDerivedTeamStats,
  leagueGoalsAgainstAverage,
  type TeamMatchPerspective,
} from "./derived-team-stats";

const match = (
  gf: number,
  ga: number,
  venue: "H" | "A",
): TeamMatchPerspective => ({
  gf,
  ga,
  venue,
  result: gf > ga ? "W" : gf === ga ? "D" : "L",
});

/** Agregat 3 laga Bayern Munich 2026-27 dari fixtures produksi: GF10 GA3, W2 D1, BTTS 3/3. */
const BayernMatches: TeamMatchPerspective[] = [
  match(3, 1, "A"),
  match(6, 1, "H"),
  match(1, 1, "H"),
];

test("metrik kosong di dalam blok tidak menggagalkan seluruh blok (kasus Serie A 8 Des 2026)", () => {
  /* Baris AC Milan 2026-27 dari produksi: semua 8 blok wajib terisi,
   * tetapi stats_team_form memuat metrik string kosong ("BTTS":"" ,
   * "xGF":""). Penilai lama menganggap satu metrik kosong = seluruh
   * blok tidak waras, sehingga stats_team_form "hilang" dan 20/20 tim
   * Serie A dinilai tidak lengkap — dashboard menulis "belum ada"
   * untuk data yang lengkap, dan gerbang analisis ikut menolaknya. */
  const blocks = {
    stats_xg: { MP: "14", xG: "1.40", xGA: "1.26" },
    stats_fts: { MP: "14", FTS: "0", "FTS %": "0%" },
    stats_btts: { MP: "14", BTTS: "9", "BTTS %": "64%" },
    stats_goals_conceded: { MP: "14", "Goals Conceded": "14", "Per Match": "1.00 Conceded / match" },
    stats_goals_scored: { MP: "14", "Goals Scored": "30", "Per Match": "2.14 Scored / match", "Home Advantage": "'+27%" },
    stats_over_25: { "%": "57%", MP: "14", "Over 2.5": "8" },
    stats_under: { MP: "14", "Under 2.5": "43%" },
    stats_team_form: { MP: "3", W: "1", "Last 6": "W W L W W D", BTTS: "", xGF: "" },
  };
  const quality = assessTeamStatsQuality(blocks);
  assert.deepEqual(quality.missingKeys, []);
  assert.equal(quality.valid, true);
});

test("blok yang benar-benar kosong tetap dianggap hilang", () => {
  const quality = assessTeamStatsQuality({
    stats_xg: { MP: "14", xG: "1.40" },
    stats_team_form: { BTTS: "", xGF: "" },
  });
  assert.ok(quality.missingKeys.includes("stats_team_form"));
  assert.equal(quality.valid, false);
});

test("blok turunan menghasilkan 8 blok wajib yang lolos gerbang kualitas analisis", () => {
  const blocks = buildDerivedTeamStats(BayernMatches, 1.3889);
  const quality = assessTeamStatsQuality(blocks);
  assert.deepEqual(quality.missingKeys, []);
  assert.equal(quality.valid, true);
});

test("laju gol dan proxy xG yang disusutkan ke rata-rata liga dihitung benar", () => {
  const blocks = buildDerivedTeamStats(BayernMatches, 1.3889);
  assert.equal(blocks.stats_goals_scored?.["Per Match"], "3.33 Scored / match");
  // 0.75 · 3.333 + 0.25 · 1.3889 = 2.847
  assert.equal(blocks.stats_xg?.xG, "2.85");
  assert.equal(blocks.stats_xg?.["xG vs Actual"], "+0.49");
  assert.equal(blocks.stats_team_form?.Pts, "7");
  assert.equal(blocks.stats_btts?.["BTTS %"], "100%");
});

test("tim tanpa laga menghasilkan objek kosong, bukan blok karangan", () => {
  assert.deepEqual(buildDerivedTeamStats([], 1.4), {});
});

test("rata-rata GA liga adalah total kemasukan per penampilan tim", () => {
  assert.ok(Math.abs(leagueGoalsAgainstAverage(BayernMatches) - 1.0) < 1e-9);
  assert.equal(leagueGoalsAgainstAverage([]), 0);
});
