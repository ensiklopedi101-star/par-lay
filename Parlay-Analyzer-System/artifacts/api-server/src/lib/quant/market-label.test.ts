import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { friendlyMarketLabel, marketKeyForFriendlyLabel, substitutionHint } from "./market-label";

describe("market-label", () => {
  it("label manusiawi", () => {
    assert.equal(friendlyMarketLabel("TOT:over:2"), "Over 2 Gol");
    assert.equal(friendlyMarketLabel("AH:away:1.75"), "Asian Handicap — Tim Tamu +1.75");
  });

  it("parser invers memulihkan kunci kanonik dari label ramah produksi", () => {
    /* Round-trip wajib: label yang benar-benar ditulis perekam tiket. */
    for (const key of ["ML:home", "ML:away", "ML:draw", "BTTS:yes", "BTTS:no", "TOT:over:2.5", "TOT:under:3", "AH:home:-0.5", "AH:away:1.5", "AH:home:0.25", "AH:away:0"]) {
      assert.equal(marketKeyForFriendlyLabel(friendlyMarketLabel(key)), key, key);
    }
    assert.equal(marketKeyForFriendlyLabel("label tidak dikenal"), null);
    assert.equal(marketKeyForFriendlyLabel(null), null);
  });

  it("panduan pengganti hanya untuk line bulat Totals, arah sama", () => {
    assert.ok(substitutionHint("TOT:over:2")?.includes("Over 2.5"));
    assert.ok(substitutionHint("TOT:under:3")?.includes("Under 3.5"));
    assert.equal(substitutionHint("TOT:over:2.5"), null);
    assert.equal(substitutionHint("TOT:over:2.25"), null);
    assert.equal(substitutionHint("ML:home"), null);
    assert.equal(substitutionHint("BTTS:yes"), null);
  });
});
