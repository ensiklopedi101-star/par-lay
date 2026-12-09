import { test } from "node:test";
import assert from "node:assert/strict";
import { detectCorruptStatBlock, isCupCompetitionSlug } from "./ingest-stat-guard";

/**
 * Blok korup produksi 8 Des 2026 (Serie A 2026-27, tersimpan di
 * team_season_stats): kolom stats_team_form tertukar — GF berisi
 * selisih gol, GA berisi urutan hasil, PPG berisi BTTS%, Pts berisi
 * PPG. Penjaga ingest harus menolaknya di titik masuk.
 */
const CORRUPT_AC_Milan_FORM = {
  MP: "3", W: "1", D: "0", L: "2", GF: "+16", GA: "W L L",
  GD: "W W W W W", CS: "1.40", FTS: "47%", BTTS: "", PPG: "64%",
  Pts: "2.36", xGF: "", "Next Match": "-", "Last 6": "-",
};

const CORRUPT_Monza_FORM = { ...CORRUPT_AC_Milan_FORM, GF: "-7", GA: "L W L", GD: "L L W L W L", Pts: "1.36" };

/** Payload ekstensi yang benar (Serie A 2026-27, dikirim pemilik). */
const CLEAN_ROMA_FORM = {
  MP: "6", W: "5", D: "0", L: "1", GF: "21", GA: "6", GD: "15",
  Pts: "15", "Last 6": "L W W W W W", PPG: "2.50", CS: "33%",
  FTS: "17%", BTTS: "50%", "Over 2.5": "83%",
};

/** GD negatif itu SAH — jangan sampai penjaga menolaknya. */
const CLEAN_Atalanta_FORM = {
  MP: "6", W: "2", D: "3", L: "1", GF: "11", GA: "12", GD: "-1",
  Pts: "9", "Last 6": "D W D W L D", PPG: "1.50", CS: "17%",
  FTS: "17%", BTTS: "67%", "Over 2.5": "83%",
};

test("blok form korup produksi ditolak", () => {
  assert.ok(detectCorruptStatBlock("stats_team_form", CORRUPT_AC_Milan_FORM));
  assert.ok(detectCorruptStatBlock("stats_team_form", CORRUPT_Monza_FORM));
});

test("payload form ekstensi yang benar lolos, termasuk GD negatif", () => {
  assert.equal(detectCorruptStatBlock("stats_team_form", CLEAN_ROMA_FORM), null);
  assert.equal(detectCorruptStatBlock("stats_team_form", CLEAN_Atalanta_FORM), null);
});

test("inkonsistensi aritmetika form tertangkap walau semua nilai tampak wajar", () => {
  // Pts digeser satu kolom: angka semua positif & bulat, tapi 3·W+D ≠ Pts.
  const shifted = { ...CLEAN_ROMA_FORM, Pts: "2.50", PPG: "15" };
  assert.ok(detectCorruptStatBlock("stats_team_form", shifted));
});

test("blok xG sah lolos: xGD negatif dan 'xG vs Actual' bertanda diizinkan", () => {
  const xg = { MP: "14", xG: "1.11", xGA: "2.13", xGD: "-1.02", GF: "0.71", GA: "1.86", "xG vs Actual": "-0.40" };
  assert.equal(detectCorruptStatBlock("stats_xg", xg), null);
});

test("rasio di atas 100% yang sah (Home Advantage) lolos; persentase kejadian >100% ditolak", () => {
  assert.equal(
    detectCorruptStatBlock("stats_goals_scored", { MP: "14", "Home Advantage": "+114%" }),
    null,
  );
  assert.ok(detectCorruptStatBlock("stats_btts", { MP: "14", "BTTS %": "164%" }));
});

test("rekor W-D-L HT tidak dianggap angka negatif; blok kosong bukan urusan penjaga", () => {
  assert.equal(detectCorruptStatBlock("stats_ht", { MP: "14", "W - D - L (HT)": "3-1-2" }), null);
  assert.equal(detectCorruptStatBlock("stats_team_form", { MP: "", W: "" }), null);
});

test("slug kompetisi piala dikenali luas; liga domestik tidak", () => {
  for (const cup of ["uefa-champions-league", "international-world-cup", "germany-dfb-pokal", "england-fa-cup", "spain-copa-del-rey", "netherlands-knvb-cup", "france-coupe-de-france"]) {
    assert.equal(isCupCompetitionSlug(cup), true, cup);
  }
  for (const league of ["germany-bundesliga", "england-premier-league", "england-championship", "italy-serie-a"]) {
    assert.equal(isCupCompetitionSlug(league), false, league);
  }
});
