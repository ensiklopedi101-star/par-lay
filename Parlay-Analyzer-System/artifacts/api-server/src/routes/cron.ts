import { Router, type IRouter } from "express";
import { fetchAndSaveAllLeagues, fetchAndSaveLeagueOdds, DEFAULT_LEAGUES, getConfiguredScanDays, getConfiguredBookmakers } from "../services/odds-fetcher";
import { logger } from "../lib/logger";
import { runRevalidation } from "../services/revalidation";
import { runClosingOddsCapture, runOutcomeSettlement } from "../services/closing-odds-capture";
import { refreshElapsedFixtureResults } from "../services/fixture-results";
import { runAutoAnalysis } from "../services/auto-analysis";
import { supabase } from "../lib/supabase-client";
import { isCronAuthorized } from "../lib/cron-auth";
import { parseMaxEvents } from "../lib/cron-params";
import { closeStaleSyncRuns } from "../services/sync-runs";
import { leaguesForDailySync, remainingMs, stepBudgetMs } from "../services/daily-plan";

const router: IRouter = Router();

const CRON_SECRET = process.env["CRON_SECRET"];

/** Batas waktu nyata fungsi Vercel: `vercel.json` → `maxDuration: 60`. */
const VERCEL_FUNCTION_LIMIT_MS = 60_000;
/**
 * Anggaran daily sengaja di bawah batas fungsi. Sisa ±15 detik dipakai untuk
 * cold start, latensi jaringan, dan penulisan respons.
 */
const DAILY_TIME_BUDGET_MS = 45_000;
/** Anggaran maksimal untuk satu liga pada sync harian. */
const DAILY_SYNC_MAX_MS = 12_000;
/** Anggaran maksimal analisis AI. */
const DAILY_ANALYZE_MAX_MS = 18_000;
/** Analisis tidak dijalankan bila anggarannya di bawah ini. */
const DAILY_ANALYZE_MIN_MS = 3_000;
/** Waktu yang disisakan untuk closing/outcomes setelah analisis. */
const DAILY_RESERVE_AFTER_ANALYZE_MS = 6_000;
/** Jumlah event per liga pada sync harian (hemat kuota). */
const DAILY_SYNC_MAX_EVENTS = 10;

function isAuthorized(req: any): boolean {
  return isCronAuthorized({
    secret: CRON_SECRET,
    headerSecret: req.headers["x-cron-secret"] ?? req.headers["X-Cron-Secret"],
    authorization: req.headers["authorization"],
    queryToken: req.query["token"],
  });
}

/**
 * Cron-safe endpoint for external cron services (e.g. cron-job.org).
 *
 * GET /api/cron?token=<CRON_SECRET>&action=closing  -> isi odds_close untuk
 *   fixture yang kick-off dalam 10 menit. Biaya kuota nol (membaca snapshot
 *   yang sudah tersimpan). Aman dipanggil sesering apa pun.
 * GET /api/cron?token=<CRON_SECRET>&action=outcomes -> isi outcome pada
 *   prediction_selections dari skor akhir. Tanpa ini, ledger tidak akan
 *   pernah punya hasil dan Fase 3 mustahil dievaluasi.
 *
 * GET /api/cron?token=<CRON_SECRET>&action=results -> tarik skor akhir fixture yang
 *   sudah lewat (tanpa AI, tanpa evaluasi prediksi). Ini yang membuat rantai
 *   settlement punya bahan; sebelumnya hanya dijadwalkan `node-cron` yang
 *   tidak hidup di Vercel.
 * GET /api/cron?token=<CRON_SECRET>&action=analyze -> analisis AI untuk fixture
 *   akan datang yang belum dianalisis, dengan anggaran waktu. Aman dipanggil
 *   berulang: yang sudah dianalisis tidak diulang.
 * GET /api/cron?token=<CRON_SECRET>&action=daily  -> SEMUA tugas harian dalam
 *   satu panggilan: sync tiap liga, results, closing, outcomes. Wajib di
 *   Vercel Hobby karena hanya tersedia dua slot cron.
 * GET /api/cron?token=<CRON_SECRET>&action=keep-alive  -> lightweight ping, no odds API calls
 * GET /api/cron?token=<CRON_SECRET>&action=sync        -> trigger full odds sync
 * GET /api/cron?token=<CRON_SECRET>&action=revalidate  -> refresh active pre-kickoff prediction tags (DITUNGGU; juga menumpang action=analyze dan action=daily)
 * GET /api/cron?token=<CRON_SECRET>&action=reanalyze  -> DIPENSIUNKAN (410; pakai POST /sync/reanalyze admin)
 * GET /api/cron?token=<CRON_SECRET>&action=backfill   -> DIPENSIUNKAN (410; pakai POST /sync/backfill-baseline admin)
 * GET /api/cron?token=<CRON_SECRET>&action=learning   -> siklus pembelajaran
 *   otonom harian (klasifikasi sebab menang/kalah -> proposal kebijakan ->
 *   backtest gerbang statistik -> promosi). Idempoten per hari.
 * GET /api/cron?token=<CRON_SECRET>&action=team-stats-snapshot -> salin
 *   team_season_stats ke snapshot mingguan point-in-time (idempoten per
 *   pekan ISO; juga berjalan sebagai langkah harian di action=daily).
 *
 * Keep-alive is recommended for 30-minute pings to keep a Replit workspace alive
 * without burning the Odds-API free-plan quota.
 */
async function handleCron(req: any, res: any) {
  if (!CRON_SECRET) {
    res.status(503).json({ error: "CRON_SECRET not configured" });
    return;
  }

  if (!isAuthorized(req)) {
    res.status(401).json({ error: "Invalid cron secret" });
    return;
  }

  const action = (req.query["action"] as string | undefined) ?? "keep-alive";

  if (action === "sync") {
    /*
     * Satu liga per panggilan bila `league` diberikan.
     *
     * Siklus penuh menyapu tujuh liga dengan jeda 300 ms per event dan
     * backoff rate-limit sampai 300 detik — jauh melewati batas 60 detik
     * fungsi Vercel Hobby, sehingga kena 504 sebelum selesai. Memecahnya per
     * liga membuat tiap panggilan pendek dan muat dalam batas, dengan hasil
     * yang sama bila pemicunya menggilir semua liga.
     */
    const requestedLeague = typeof req.query["league"] === "string" ? req.query["league"] : null;
    /* `?max=` membatasi jumlah event per liga agar matriks GitHub Actions
     * (7 liga paralel) tidak menghabiskan kuota 100 permintaan/jam. */
    const maxEvents = parseMaxEvents(req.query["max"]);

    if (requestedLeague) {
      const league = DEFAULT_LEAGUES.find((l) => l.slug === requestedLeague);
      if (!league) {
        res.status(404).json({
          error: `Liga tidak dikenal: ${requestedLeague}`,
          known_leagues: DEFAULT_LEAGUES.map((l) => l.slug),
        });
        return;
      }

      (async () => {
        const scanDays = await getConfiguredScanDays();
        const bookmakers = await getConfiguredBookmakers();
        const { data } = await supabase
          .from("leagues")
          .select("id, name, slug")
          .eq("is_active", true);
        const leagueIdMap = new Map(
          (data ?? []).map((l: { slug?: string; name?: string; id: number }) => [
            l.slug ?? l.name,
            l.id,
          ]),
        );
        return fetchAndSaveLeagueOdds(
          league,
          String(process.env["ODDS_API_KEY"]),
          bookmakers,
          leagueIdMap as Map<string, number>,
          { upcomingWindowDays: scanDays, ...(maxEvents == null ? {} : { maxEvents }) },
        );
      })()
        .then((result) => {
          res.json({
            message: `Sync liga ${requestedLeague} selesai`,
            maxEvents: maxEvents ?? null,
            result,
            timestamp: new Date().toISOString(),
          });
        })
        .catch((err) => {
          logger.error({ err, league: requestedLeague }, "Cron-triggered league sync failed");
          res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
        });
      return;
    }

    const leagues = DEFAULT_LEAGUES.map((l) => l.slug);

    /*
     * DITUNGGU, bukan "fire-and-forget".
     *
     * Versi sebelumnya menjawab `{message: "started in background"}` lebih dulu
     * lalu melanjutkan sync. Di serverless, setelah respons dikirim instance
     * boleh dibekukan; akibatnya `sync_runs` tertinggal `running` (bukti: run
     * 568) dan pekerjaannya tidak pernah selesai. `fetchAndSaveAllLeagues`
     * sudah punya anggaran 45 detik dan menutup run di `finally`, jadi
     * menunggunya aman di bawah `maxDuration: 60`.
     */
    try {
      const outcome = await fetchAndSaveAllLeagues();
      res.json({
        message:
          outcome.status === "skipped"
            ? `Sync dilewati (${outcome.reason ?? "tanpa alasan"})`
            : "Sync selesai",
        leagues,
        outcome,
        hint: "Untuk pemanggil berbatas waktu ketat, pakai ?action=sync&league=<slug>&max=<n> satu per satu.",
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      logger.error({ err }, "Cron-triggered odds sync failed");
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (action === "revalidate") {
    /* DITUNGGU, bukan fire-and-forget (audit 8 Des 2026): versi lama
     * menjawab "started in background" lalu bekerja setelah respons —
     * di serverless instance dibekukan dan pekerjaannya hilang, yang
     * terbukti dari `last_revalidated_at` produksi yang berhenti di
     * 24 Okt 2026. Revalidasi murni baca/tulis DB (tanpa LLM), jadi
     * menunggu aman; hasilnya juga ditulis ke automation_job_runs. */
    const revalidateStartedAt = new Date();
    try {
      const summary = await runRevalidation();
      const { recordJobRun } = await import("../services/job-runs");
      await recordJobRun({
        job: "revalidate",
        source: "cron",
        status: "completed",
        summary: summary as unknown as Record<string, unknown>,
        startedAt: revalidateStartedAt,
      });
      res.json({ message: "Revalidasi prediksi selesai", ...summary, timestamp: new Date().toISOString() });
    } catch (err) {
      logger.error({ err }, "Cron-triggered prediction revalidation failed");
      const { recordJobRun } = await import("../services/job-runs");
      await recordJobRun({
        job: "revalidate",
        source: "cron",
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        startedAt: revalidateStartedAt,
      });
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  if (action === "backfill" || action === "reanalyze") {
    /* DIPENSIUNKAN (audit 8 Des 2026): kedua aksi ini fire-and-forget —
     * menjawab dulu, bekerja belakangan — dan di serverless pekerjaan
     * setelah respons dibekukan, jadi keduanya tidak pernah bisa
     * diandalkan dari cron. Padanan yang DITUNGGU dan aman tersedia
     * untuk admin: POST /sync/backfill-baseline dan POST
     * /sync/reanalyze. Menjawab 410 lebih jujur daripada 200 palsu. */
    res.status(410).json({
      error: `action=${action} dipensiunkan: fire-and-forget tidak berjalan di serverless.`,
      useInstead: action === "backfill" ? "POST /sync/backfill-baseline (admin)" : "POST /sync/reanalyze (admin)",
      timestamp: new Date().toISOString(),
    });
    return;
  }

  if (action === "closing") {
    /* Dijalankan menunggu (bukan background) karena selesai dalam hitungan
       detik: tidak ada panggilan jaringan ke penyedia odds. Menunggu membuat
       kegagalan terlihat di respons, bukan hilang di log. */
    runClosingOddsCapture()
      .then((summary) => {
        res.json({
          message: "Closing odds capture selesai",
          ...summary,
          timestamp: new Date().toISOString(),
        });
      })
      .catch((err) => {
        logger.error({ err }, "Cron-triggered closing odds capture gagal");
        res.status(500).json({
          error: err instanceof Error ? err.message : String(err),
        });
      });
    return;
  }

  if (action === "notify-parlay") {
    /* Kirim tiket pasar-dulu ke Telegram pemilik sistem. Dijadwalkan
       dari cron-job.org (mis. 2x sehari); aksi ini tidak mengirim bila
       tiket tidak terbentuk atau Telegram belum dikonfigurasi, dan
       selalu menjawab alasannya di respons. */
    const { notifyParlayViaTelegram } = await import("../services/telegram-notify");
    notifyParlayViaTelegram()
      .then((summary) => {
        res.json({ message: "Notifikasi parlay diproses", ...summary, timestamp: new Date().toISOString() });
      })
      .catch((err) => {
        logger.error({ err }, "Cron-triggered parlay notification gagal");
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      });
    return;
  }

  if (action === "outcomes") {
    runOutcomeSettlement()
      .then((result) => {
        res.json({ message: "Settlement outcome selesai", ...result, timestamp: new Date().toISOString() });
      })
      .catch((err) => {
        logger.error({ err }, "Cron-triggered outcome settlement gagal");
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      });
    return;
  }

  if (action === "settle") {
    /* Settlement prediksi + leg parlay tercatat (termasuk snapshot
     * Tiket Hari Ini): mengisi hasil per leg dari skor akhir, lalu
     * menurunkan status tiket won/lost. Dibatasi pada laga yang
     * selesai dalam 5 hari terakhir agar satu putaran muat dalam
     * batas cron-job.org; runSettlement penuh tetap tersedia manual
     * lewat POST /sync/settle. Tanpa aksi ini, outcome tiket yang
     * tercatat tidak pernah terisi otomatis (celah 23 Nov 2026:
     * runSettlement hanya dipanggil scheduler internal/manual). */
    (async () => {
      const since = new Date(Date.now() - 5 * 86_400_000).toISOString();
      const { data: finished, error } = await supabase
        .from("fixtures")
        .select("fixture_id")
        .in("status_short", ["FT", "AET", "PEN", "finished", "completed", "settled"])
        .not("home_goals", "is", null)
        .not("away_goals", "is", null)
        .gte("fixture_date", since)
        .limit(200);
      if (error) throw error;
      const fixtureIds = (finished ?? []).map((f) => Number((f as { fixture_id: number }).fixture_id)).filter(Number.isFinite);
      if (fixtureIds.length === 0) {
        return { settled: 0, lessons: 0, skipped: 0, fixtures: 0 };
      }
      const { runSettlement } = await import("../services/settlement");
      /*
       * refreshResults TIDAK lagi dimatikan (perbaikan 26 Nov 2026):
       * dengan refreshResults:false setiap settlement cron tercatat
       * sebagai manual_score_entry / tidak terverifikasi provider, dan
       * gerbang audit pembelajaran (learning-audit.ts) meng-exclude
       * 100% evaluasi baru — sistem tidak pernah belajar dari hasil
       * yang ia settle sendiri. Refresh di sini berkelompok per liga
       * (satu panggilan historis per liga untuk fixture yang sudah
       * final ini), dan fixtureIds sudah dibatasi ≤200 laga 5 hari
       * terakhir, jadi biaya kuotanya terukur. Fixture yang tidak
       * dikonfirmasi provider pada putaran ini tetap jujur tercatat
       * fixture_cache dan excluded dari pembelajaran.
       */
      const result = await runSettlement({ fixtureIds, refreshResults: true });
      return { ...result, fixtures: fixtureIds.length };
    })()
      .then((result) => {
        res.json({ message: "Settlement prediksi & tiket selesai", ...result, timestamp: new Date().toISOString() });
      })
      .catch((err) => {
        logger.error({ err }, "Cron-triggered settlement gagal");
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      });
    return;
  }

  if (action === "learning") {
    /* Siklus pembelajaran otonom harian: backfill evaluasi dari
     * prediksi yang sudah settle, klasifikasikan sebab menang/kalah
     * per prediksi (kategori market_selection / probability_calibration
     * / odds_value / data_quality / league_context / match_variance /
     * successful_pattern / insufficient_evidence), susun proposal
     * kebijakan, backtest kronologis ≥100 latih + ≥100 holdout, dan
     * promosi otomatis hanya bila semua gerbang lolos.
     *
     * Celah yang ditutup aksi ini (audit 24 Nov 2026): satu-satunya
     * pemanggil runAutonomousLearningCycle sebelumnya adalah scheduler
     * internal node-cron yang nonaktif secara bawaan, sementara P8
     * menetapkan cron-job.org sebagai satu-satunya pemicu terjadwal —
     * jadi di produksi siklus ini tidak pernah berjalan sendiri dan
     * pembelajaran hanya bergerak bila admin menekan tombol manual.
     * Siklus ini idempoten per hari (kunci daily:Asia/Makassar), jadi
     * aman dipanggil lebih dari sekali sehari. */
    (async () => {
      const { runAutonomousLearningCycle } = await import("../services/prompt-learning");
      return runAutonomousLearningCycle();
    })()
      .then((result) => {
        res.json({ message: "Siklus pembelajaran selesai", ...result, timestamp: new Date().toISOString() });
      })
      .catch((err) => {
        logger.error({ err }, "Cron-triggered learning cycle gagal");
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      });
    return;
  }

  if (action === "analyze") {
    /* Analisis AI dengan anggaran waktu.
     *
     * Ini yang selama ini tidak ada: prediksi hanya lahir kalau ada yang
     * menekan tombol. Batch scanner di `/api/analyze/batch` tidak bisa dipakai
     * cron karena ia menyelesaikan hingga 20 fixture tanpa satu pun
     * pemeriksaan waktu — di Vercel fungsi diputus pada 60 detik dan sisanya
     * hilang tanpa jejak.
     *
     * Bukti dari DB: maksimum 6 prediksi per hari, semuanya dalam rentang
     * 4 menit, lalu berhenti. Itu pola eksekusi terpotong.
     */
    /* Bawaan 10 (bukan 3): dengan job analyze tiap 6 jam, 3 per putaran
     * hanya menguras ±12 fixture/hari dan antrean tidak habis sebelum
     * kick-off terdekat. Anggaran waktu tetap penjaga sebenarnya —
     * runAutoAnalysis berhenti sendiri sebelum batas Vercel, jadi
     * menaikkan limit aman; fixture diproses dari kick-off terdekat. */
    const rawLimit = Number(req.query["limit"]);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.trunc(rawLimit), 20) : 10;
    /* Bawaan 20 detik (bukan 38): cron-job.org memutus permintaan pada ±30
     * detik dan melaporkan "Failed (timeout)" walau pekerjaan di
     * server sebenarnya selesai — status gagal palsu yang menutupi
     * ringkasan asli. 20 detik memberi ruang cold-start + serialisasi
     * respons di bawah batas itu; pekerjaan tetap berhenti sendiri
     * lewat anggaran yang sama. `&budgetMs=` tetap bisa menaikkan
     * sampai 50 detik untuk pemanggil yang batasnya lebih longgar. */
    const rawBudget = Number(req.query["budgetMs"]);
    const budgetMs = Number.isFinite(rawBudget) && rawBudget >= 10_000
      ? Math.min(Math.trunc(rawBudget), 50_000)
      : 20_000;
    const analyzeStartedAt = new Date();
    runAutoAnalysis({ limit, budgetMs })
      .then(async (summary) => {
        /* Jejak permanen run analyze (audit 8 Des 2026): ringkasan
         * sebelumnya hanya hidup di respons cron-job.org, sehingga
         * hari tanpa prediksi tidak bisa dibedakan dari job mati. */
        const { recordJobRun, analyzeRunStatus } = await import("../services/job-runs");
        await recordJobRun({
          job: "analyze",
          source: "cron",
          status: analyzeRunStatus(summary as unknown as Record<string, unknown>),
          summary: summary as unknown as Record<string, unknown>,
          startedAt: analyzeStartedAt,
        });
        /* Revalidasi menumpang job analyze (audit 8 Des 2026): ia mati
         * sejak 24 Okt 2026 karena tidak ada pemicu terjadwal yang
         * menjalankannya. Ia murni DB (tanpa LLM) dan murah untuk
         * prediksi aktif yang sedikit, jadi menjalankan di sini —
         * setelah analisis, ditunggu — memberinya irama 4×/hari dari
         * job cron-job.org yang SUDAH terdaftar, tanpa job baru.
         * Kegagalannya tidak menggagalkan respons analyze. */
        let revalidation: unknown = null;
        try {
          const revalidateStartedAt = new Date();
          const revalSummary = await runRevalidation();
          revalidation = revalSummary;
          await recordJobRun({
            job: "revalidate",
            source: "cron:analyze",
            status: "completed",
            summary: revalSummary as unknown as Record<string, unknown>,
            startedAt: revalidateStartedAt,
          });
        } catch (revalErr) {
          logger.error({ err: revalErr }, "Revalidasi sesudah analyze gagal");
          revalidation = { error: revalErr instanceof Error ? revalErr.message : String(revalErr) };
        }
        res.json({ message: "Analisis otomatis selesai", ...summary, revalidation });
      })
      .catch(async (err) => {
        logger.error({ err }, "Cron-triggered auto analysis gagal");
        const { recordJobRun } = await import("../services/job-runs");
        await recordJobRun({
          job: "analyze",
          source: "cron",
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
          startedAt: analyzeStartedAt,
        });
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      });
    return;
  }

  if (action === "team-stats-snapshot") {
    /* Snapshot mingguan statistik tim: menyalin team_season_stats per
     * pekan ISO ke team_stats_snapshots agar backtest/kalibrasi bisa
     * membaca statistik point-in-time, bukan versi hari ini untuk
     * pertandingan masa lalu (look-ahead). Idempoten per pekan; paksa
     * dengan &force=1 bila perlu menulis ulang pekan berjalan. */
    const { captureWeeklyTeamStatsSnapshots } = await import("../services/team-stats-snapshots");
    captureWeeklyTeamStatsSnapshots({ force: req.query["force"] === "1" })
      .then((summary) => {
        res.json({ message: "Snapshot statistik tim selesai", ...summary, timestamp: new Date().toISOString() });
      })
      .catch((err) => {
        logger.error({ err }, "Cron-triggered team stats snapshot gagal");
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      });
    return;
  }

  if (action === "results") {
    /* Penarikan skor sengaja TIDAK memakai AI dan tidak mengevaluasi prediksi:
     * hanya mengisi `status_short` + `home_goals` + `away_goals`. Memisahkannya
     * dari `runSettlement()` membuat tugas ini cukup cepat untuk batas 60 detik
     * Vercel, dan kegagalan Gemini tidak pernah menghalangi skor masuk. */
    const limit = Number(req.query["limit"]) || undefined;
    refreshElapsedFixtureResults({ limit })
      .then((summary) => {
        res.json({ message: "Penarikan hasil fixture selesai", ...summary });
      })
      .catch((err) => {
        logger.error({ err }, "Cron-triggered fixture results refresh gagal");
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      });
    return;
  }

  if (action === "daily") {
    /*
     * Satu slot cron untuk seluruh tugas harian.
     *
     * Vercel Hobby hanya mengizinkan cron sekali sehari, jadi beberapa tugas
     * harus berbagi satu panggilan. Yang sering dilupakan: fungsi ini dibatasi
     * **60 detik** (`vercel.json` → `maxDuration`). Versi lama menjalankan sync
     * tujuh liga lebih dulu; tujuh liga tidak mungkin selesai dalam 60 detik,
     * sehingga fungsi dipotong sebelum `analyze` — dan `prediction_selections`
     * tetap nol selamanya.
     *
     * Urutan sekarang berdasarkan nilai per detik:
     *   1. `reap`     — tutup run zombie (murah, mencegah status bohong)
     *   2. `sync`     — SATU liga bergiliran, maksimal 10 event, ≤12 detik
     *   3. `analyze`  — inti sistem, anggaran dijamin lebih dulu
     *   4. `results`  — skor akhir untuk settlement
     *   5. `closing` + `outcomes` — hanya DB, murah
     *
     * Setiap langkah mencatat `skipped` bila anggaran habis, sehingga respons
     * cron membedakan "gagal" dari "tidak dijalankan karena waktu".
     */
    const runDaily = async () => {
      const startedAt = Date.now();
      const deadlineAt = startedAt + DAILY_TIME_BUDGET_MS;

      interface StepResult {
        step: string;
        ok: boolean;
        skipped?: boolean;
        ms: number;
        result?: unknown;
        error?: string;
      }

      const step = async <T>(name: string, fn: () => Promise<T>): Promise<StepResult> => {
        const t0 = Date.now();
        try {
          const result = await fn();
          return { step: name, ok: true, ms: Date.now() - t0, result };
        } catch (err) {
          logger.error({ err, step: name }, "[CRON-DAILY] Langkah gagal");
          return {
            step: name,
            ok: false,
            ms: Date.now() - t0,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      };

      const skippedStep = (name: string, reason: string): StepResult => ({
        step: name,
        ok: false,
        skipped: true,
        ms: 0,
        error: `Dilewati: ${reason}`,
      });

      const steps: StepResult[] = [];

      /* 0. Tutup run yang menggantung. Murah, dan mencegah panel menampilkan
       * "Berjalan" untuk proses yang sudah mati. */
      steps.push(await step("reap", () => closeStaleSyncRuns()));

      /* 0b. Snapshot statistik tim mingguan — SENGAJA di depan. Ia murah
       * (idempoten per pekan: di luar penangkapan pertama hanya satu
       * query hitung), tetapi saat ditaruh paling akhir (29 Nov 2026)
       * tabelnya tetap kosong: fungsi 60 detik habis di langkah berat
       * sebelum mencapainya. Di sini ia selalu sempat, dan inilah yang
       * memberi sistem ingatan point-in-time untuk kalibrasi Fase C. */
      const { captureWeeklyTeamStatsSnapshots } = await import("../services/team-stats-snapshots");
      steps.push(await step("stats-snapshot", () => captureWeeklyTeamStatsSnapshots()));

      /* 1. Sync satu liga, bergiliran tiap hari, dibatasi ketat.
       *
       * Sync penuh tujuh liga TIDAK muat dalam 60 detik. Versi lama menaruhnya
       * paling depan, sehingga fungsi dipotong sebelum langkah lain berjalan.
       * Satu liga x 10 event cukup sebagai jaring pengaman bila pemicu GitHub
       * Actions tidak aktif, tanpa menghabiskan kuota 100 permintaan/jam. */
      const syncLeague = leaguesForDailySync(DEFAULT_LEAGUES, new Date(), 1)[0];
      const syncDeadline = Math.min(
        startedAt + DAILY_SYNC_MAX_MS,
        deadlineAt - DAILY_ANALYZE_MIN_MS - DAILY_RESERVE_AFTER_ANALYZE_MS,
      );

      if (!process.env["ODDS_API_KEY"]) {
        steps.push(skippedStep("sync", "ODDS_API_KEY tidak diset"));
      } else if (!syncLeague) {
        steps.push(skippedStep("sync", "tidak ada liga untuk disinkronkan"));
      } else if (syncDeadline - Date.now() < 1_500) {
        steps.push(skippedStep("sync", "sisa waktu tidak cukup"));
      } else {
        const scanDays = await getConfiguredScanDays().catch(() => 10);
        const bookmakers = await getConfiguredBookmakers();
        const leagueIdMap = await (async () => {
          const { data } = await supabase
            .from("leagues")
            .select("id, name, slug")
            .eq("is_active", true);
          return new Map((data ?? []).map((l: any) => [l.slug ?? l.name, l.id as number]));
        })().catch(() => new Map<string, number>());

        steps.push(
          await step(`sync:${syncLeague.slug}`, () =>
            fetchAndSaveLeagueOdds(
              syncLeague,
              String(process.env["ODDS_API_KEY"]),
              bookmakers,
              leagueIdMap as Map<string, number>,
              {
                upcomingWindowDays: scanDays,
                maxEvents: DAILY_SYNC_MAX_EVENTS,
                deadlineAt: syncDeadline,
              },
            ),
          ),
        );
      }

      /* 2. Analisis AI — inti sistem dan satu-satunya pengisi
       * `prediction_selections`. Dijalankan sebelum skor/closing supaya tetap
       * kebagian waktu; langkah murah menyusul. */
      const analyzeBudget = stepBudgetMs(
        deadlineAt,
        DAILY_ANALYZE_MAX_MS,
        DAILY_RESERVE_AFTER_ANALYZE_MS,
      );
      if (analyzeBudget >= DAILY_ANALYZE_MIN_MS) {
        steps.push(
          await step("analyze", async () => {
            const analyzeStartedAt = new Date();
            const summary = await runAutoAnalysis({ limit: 3, budgetMs: analyzeBudget });
            const { recordJobRun, analyzeRunStatus } = await import("../services/job-runs");
            await recordJobRun({
              job: "analyze",
              source: "cron:daily",
              status: analyzeRunStatus(summary as unknown as Record<string, unknown>),
              summary: summary as unknown as Record<string, unknown>,
              startedAt: analyzeStartedAt,
            });
            return summary;
          }),
        );
      } else {
        steps.push(skippedStep("analyze", "sisa anggaran waktu < 3 detik"));
      }

      /* 2b. Revalidasi prediksi aktif — murni DB, murah, dan inilah
       * jaring pengaman hariannya bila job analyze cron-job.org tidak
       * jalan (di sanalah ia menumpang; lihat action=analyze). */
      steps.push(await step("revalidate", async () => {
        const revalidateStartedAt = new Date();
        const summary = await runRevalidation();
        const { recordJobRun } = await import("../services/job-runs");
        await recordJobRun({
          job: "revalidate",
          source: "cron:daily",
          status: "completed",
          summary: summary as unknown as Record<string, unknown>,
          startedAt: revalidateStartedAt,
        });
        return summary;
      }));

      /* 3. Skor akhir — bahan mentah settlement. Dilewati bila waktu habis. */
      if (remainingMs(deadlineAt) > 10_000) {
        steps.push(await step("results", () => refreshElapsedFixtureResults({})));
      } else {
        steps.push(skippedStep("results", "sisa anggaran waktu < 10 detik"));
      }

      /* 4. Odds penutup & outcome ledger: hanya baca/tulis DB, murah. */
      steps.push(await step("closing", () => runClosingOddsCapture()));
      steps.push(await step("outcomes", () => runOutcomeSettlement()));

      return {
        message: "Rangkaian tugas harian selesai",
        totalMs: Date.now() - startedAt,
        budgetMs: DAILY_TIME_BUDGET_MS,
        functionLimitMs: VERCEL_FUNCTION_LIMIT_MS,
        failedSteps: steps.filter((s) => !s.ok && !s.skipped).map((s) => s.step),
        skippedSteps: steps.filter((s) => s.skipped).map((s) => s.step),
        steps,
      };
    };

    try {
      const summary = await runDaily();
      res.json(summary);
    } catch (err) {
      logger.error({ err }, "Cron harian gagal total");
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
    return;
  }

  /* action=reanalyze & action=backfill ditangani di atas (410). */

  /*
   * Keep-alive juga menjadi "penyapu" run yang menggantung.
   *
   * Ping ringan ini ideal untuk tugas pemeliharaan: tidak memanggil Odds-API,
   * tidak membakar kuota, dan biasanya dijadwalkan tiap 30 menit — cukup rapat
   * dibanding ambang basi 10 menit. Dengan begitu panel tidak pernah lebih dari
   * ~30 menit menampilkan "Berjalan" untuk proses yang sudah mati.
   */
  const reaped = await closeStaleSyncRuns();

  res.json({
    ok: true,
    action: "keep-alive",
    staleRunsClosed: reaped.closed,
    staleRunIds: reaped.ids,
    timestamp: new Date().toISOString(),
  });
}

// The router is mounted at `/api`, so this route is exposed as `/api/cron`.
router.get("/cron", handleCron);

export default router;
