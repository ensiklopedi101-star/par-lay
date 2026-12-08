import { test } from "node:test";
import assert from "node:assert/strict";
import { deliveryStatusForSend } from "./telegram-notify";
import { analyzeRunStatus } from "./job-runs";

/**
 * Audit alur 8 Des 2026: pencatatan tiket menempel pada keberhasilan
 * kirim Telegram dan ringkasan run analyze hilang tanpa jejak. Tes ini
 * mengunci klasifikasi status yang kini disimpan ke database.
 */
test("status kirim: terkirim adalah 'sent' apa pun konfigurasi", () => {
  assert.equal(deliveryStatusForSend(true, true), "sent");
  assert.equal(deliveryStatusForSend(true, false), "sent");
});

test("status kirim: gagal dengan kredensial terpasang adalah 'send_failed'", () => {
  assert.equal(deliveryStatusForSend(false, true), "send_failed");
});

test("status kirim: gagal tanpa kredensial adalah 'not_configured'", () => {
  assert.equal(deliveryStatusForSend(false, false), "not_configured");
});

test("status run analyze: ada hasil 'completed', nol hasil 'empty', tanpa ringkasan 'failed'", () => {
  assert.equal(analyzeRunStatus({ analysed: 3 }), "completed");
  assert.equal(analyzeRunStatus({ analysed: 0, candidates: 5 }), "empty");
  assert.equal(analyzeRunStatus(null), "failed");
  assert.equal(analyzeRunStatus(undefined), "failed");
});
