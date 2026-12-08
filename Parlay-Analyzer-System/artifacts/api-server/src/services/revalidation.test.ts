import { test } from "node:test";
import assert from "node:assert/strict";
import { marketKey } from "./revalidation";

/**
 * Revalidasi dihidupkan lagi 8 Des 2026 (mati sejak 24 Okt karena tak
 * ada pemicu terjadwal). Tes ini mengunci pemetaan pasar yang menjadi
 * dasar penandaannya — pasar yang salah petakan akan menandai prediksi
 * dengan harga yang salah.
 */
test("marketKey memetakan label pasar ke tipe harga", () => {
  assert.equal(marketKey("Home Win").type, "home");
  assert.equal(marketKey("1").type, "home");
  assert.equal(marketKey("Away Win").type, "away");
  assert.equal(marketKey("2").type, "away");
  assert.equal(marketKey("Draw").type, "draw");
  assert.equal(marketKey("X").type, "draw");
  assert.equal(marketKey("Over 2.5 Goals").type, "over");
  assert.equal(marketKey("Under 3 Goals").type, "under");
  assert.equal(marketKey("BTTS_Yes").type, "btts_yes");
  assert.equal(marketKey("Both Teams To Score Yes").type, "btts_yes");
  assert.equal(marketKey("BTTS_No").type, "btts_no");
});

test("marketKey: label tak dikenal dan kosong menjadi 'unknown' (tidak ditebak)", () => {
  assert.equal(marketKey("Asian Handicap -1").type, "unknown");
  assert.equal(marketKey("").type, "unknown");
  assert.equal(marketKey(null).type, "unknown");
});
