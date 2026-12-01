/**
 * Backtest kontrafaktual tiket lama vs sistem probabilitas baru
 * (29 Nov 2026, atas perintah pemilik: "backtest dengan sistem baru
 * terhadap hasil prediksi parlay yang lalu").
 *
 * Pertanyaannya bukan "apakah tiket lama menang?" — itu sudah
 * diketahui dari settlement. Pertanyaannya: **siapa yang berkata
 * lebih jujur tentang tiket-tiket itu** —
 *   sistem LAMA: probabilitas gabungan yang tersimpan di tiket saat
 *     dicatat (p_final tercemar bobot model 0,30–0,35), atau
 *   sistem BARU: probabilitas fair pasar murni per leg (PR #80),
 *     digabungkan perkalian (leg antar-laga independen; koreksi
 *     korelasi tidak diterapkan di sini karena leg berasal dari laga
 *     berbeda — pDecision komposer sudah konservatif untuk itu).
 *
 * Fair per leg diambil dari ledger `prediction_selections`
 * (close_fair_prob bila ada — estimasi kebenaran terbaik — selain
 * itu p_market_fair). Modul ini murni: pemetaan label→market_key dan
 * pemilihan baris ledger terjadi di service.
 *
 * Tiket yang dinilai hanya yang lolos penyaring laporan live
 * (varian resmi, tidak tercemar look-ahead, bukan duplikat) dan
 * sudah settled won/lost dengan seluruh leg settled. Sisanya
 * dihitung terbuka sebagai terlewat, tidak disembunyikan.
 */

export type CounterfactualVariant = "Utama" | "Booster" | "Jackpot";

export interface CounterfactualLegInput {
  result: string | null;
  /** Probabilitas leg yang tersimpan saat tiket dicatat (sistem lama). */
  storedProb: number | null;
  /** Probabilitas fair pasar murni leg (sistem baru); null = tak ada di ledger. */
  fairProb: number | null;
}

export interface CounterfactualTicketInput {
  id: string;
  variant: CounterfactualVariant;
  /** "won" | "lost" (status lain tidak dinilai). */
  status: string;
  /** win_probability tersimpan di tiket (janji sistem lama). */
  promisedProb: number | null;
  legs: CounterfactualLegInput[];
}

export interface SystemScore {
  /** Jumlah kemenangan yang "diharapkan" sistem: Σ probabilitas. */
  expectedWins: number;
  brier: number | null;
  logLoss: number | null;
  /** Peluang tidak ada satu pun kemenangan bila sistem ini benar: Π(1−p). */
  probZeroWins: number | null;
  avgPromised: number | null;
}

export interface VariantCounterfactual {
  variant: CounterfactualVariant;
  tickets: number;
  actualWins: number;
  oldSystem: SystemScore;
  newSystem: SystemScore;
}

export interface TicketCounterfactualReport {
  evaluatedTickets: number;
  skippedIncomplete: number;
  ticketsWithoutFairCoverage: number;
  actualWins: number;
  variants: VariantCounterfactual[];
  overall: { oldSystem: SystemScore; newSystem: SystemScore };
  legs: {
    total: number;
    hitRate: number | null;
    avgStoredProb: number | null;
    avgFairProb: number | null;
  };
  verdict: string;
}

const SETTLED = new Set(["WIN", "LOSS", "PUSH", "HALF_WIN", "HALF_LOSS"]);
const HITS = new Set(["WIN", "HALF_WIN"]);
const clip = (p: number): number => Math.min(0.999, Math.max(0.001, p));

interface Acc {
  n: number;
  actual: number;
  expOld: number;
  expNew: number;
  brierOld: number;
  brierNew: number;
  llOld: number;
  llNew: number;
  zeroOld: number;
  zeroNew: number;
  sumOld: number;
  sumNew: number;
}

const newAcc = (): Acc => ({
  n: 0, actual: 0, expOld: 0, expNew: 0, brierOld: 0, brierNew: 0,
  llOld: 0, llNew: 0, zeroOld: 1, zeroNew: 1, sumOld: 0, sumNew: 0,
});

function scoreOf(acc: Acc, which: "old" | "new"): SystemScore {
  if (acc.n === 0) {
    return { expectedWins: 0, brier: null, logLoss: null, probZeroWins: null, avgPromised: null };
  }
  return which === "old"
    ? {
      expectedWins: acc.expOld,
      brier: acc.brierOld / acc.n,
      logLoss: acc.llOld / acc.n,
      probZeroWins: acc.zeroOld,
      avgPromised: acc.sumOld / acc.n,
    }
    : {
      expectedWins: acc.expNew,
      brier: acc.brierNew / acc.n,
      logLoss: acc.llNew / acc.n,
      probZeroWins: acc.zeroNew,
      avgPromised: acc.sumNew / acc.n,
    };
}

export function buildTicketCounterfactual(
  tickets: CounterfactualTicketInput[],
): TicketCounterfactualReport {
  let skippedIncomplete = 0;
  let withoutFair = 0;
  const byVariant = new Map<CounterfactualVariant, Acc>();
  const overall = newAcc();
  let legTotal = 0;
  let legHits = 0;
  let legStoredSum = 0;
  let legStoredN = 0;
  let legFairSum = 0;
  let legFairN = 0;

  for (const ticket of tickets) {
    const status = ticket.status.toLowerCase();
    if (status !== "won" && status !== "lost") continue;
    if (ticket.legs.length === 0 || ticket.legs.some((l) => !l.result || !SETTLED.has(l.result))) {
      skippedIncomplete += 1;
      continue;
    }
    const actual = status === "won" ? 1 : 0;
    const pOld = ticket.promisedProb != null && ticket.promisedProb > 0 && ticket.promisedProb < 1
      ? ticket.promisedProb
      : ticket.legs.every((l) => l.storedProb != null)
        ? ticket.legs.reduce((acc, l) => acc * (l.storedProb as number), 1)
        : null;
    if (pOld == null) {
      skippedIncomplete += 1;
      continue;
    }
    const fairCovered = ticket.legs.every((l) => l.fairProb != null && l.fairProb > 0 && l.fairProb < 1);
    if (!fairCovered) withoutFair += 1;

    for (const leg of ticket.legs) {
      legTotal += 1;
      if (leg.result && HITS.has(leg.result)) legHits += 1;
      if (leg.storedProb != null) { legStoredSum += leg.storedProb; legStoredN += 1; }
      if (leg.fairProb != null) { legFairSum += leg.fairProb; legFairN += 1; }
    }

    /* Skor head-to-head yang adil hanya pada tiket ber-cover fair penuh. */
    if (!fairCovered) continue;
    const pNew = ticket.legs.reduce((acc, l) => acc * (l.fairProb as number), 1);
    const acc = byVariant.get(ticket.variant) ?? newAcc();
    for (const target of [acc, overall]) {
      target.n += 1;
      target.actual += actual;
      target.expOld += pOld;
      target.expNew += pNew;
      target.brierOld += (pOld - actual) ** 2;
      target.brierNew += (pNew - actual) ** 2;
      target.llOld += -(actual * Math.log(clip(pOld)) + (1 - actual) * Math.log(1 - clip(pOld)));
      target.llNew += -(actual * Math.log(clip(pNew)) + (1 - actual) * Math.log(1 - clip(pNew)));
      target.zeroOld *= 1 - pOld;
      target.zeroNew *= 1 - pNew;
      target.sumOld += pOld;
      target.sumNew += pNew;
    }
    byVariant.set(ticket.variant, acc);
  }

  const variants: VariantCounterfactual[] = (["Utama", "Booster", "Jackpot"] as const).map((variant) => {
    const acc = byVariant.get(variant) ?? newAcc();
    return {
      variant,
      tickets: acc.n,
      actualWins: acc.actual,
      oldSystem: scoreOf(acc, "old"),
      newSystem: scoreOf(acc, "new"),
    };
  });

  const oldS = scoreOf(overall, "old");
  const newS = scoreOf(overall, "new");
  let verdict: string;
  if (overall.n === 0) {
    verdict = "Belum ada tiket settled yang bisa dinilai kontrafaktual (cakupan fair ledger belum lengkap).";
  } else {
    const gapOld = Math.abs(oldS.expectedWins - overall.actual);
    const gapNew = Math.abs(newS.expectedWins - overall.actual);
    const closer = gapNew < gapOld ? "sistem BARU (pasar murni)" : gapOld < gapNew ? "sistem LAMA" : "keduanya setara";
    verdict = `${overall.n} tiket settled dinilai ulang: kemenangan aktual ${overall.actual}. `
      + `Sistem lama mengharapkan ${oldS.expectedWins.toFixed(1)} kemenangan (peluang nol-menang ${(100 * (oldS.probZeroWins ?? 0)).toFixed(1)}%), `
      + `sistem baru mengharapkan ${newS.expectedWins.toFixed(1)} (peluang nol-menang ${(100 * (newS.probZeroWins ?? 0)).toFixed(1)}%). `
      + `Yang lebih dekat ke kenyataan: ${closer}. `
      + (overall.actual === 0
        ? "Nol kemenangan bukan keajaiban statistik di bawah sistem baru — memang itulah hasil yang paling mungkin; janji sistem lama membuat nol kemenangan terlihat lebih mengejutkan daripada seharusnya."
        : "Bandingkan juga Brier/log-loss per tiket di rincian varian sebelum menyimpulkan.");
  }

  return {
    evaluatedTickets: overall.n,
    skippedIncomplete: skippedIncomplete,
    ticketsWithoutFairCoverage: withoutFair,
    actualWins: overall.actual,
    variants,
    overall: { oldSystem: oldS, newSystem: newS },
    legs: {
      total: legTotal,
      hitRate: legTotal > 0 ? legHits / legTotal : null,
      avgStoredProb: legStoredN > 0 ? legStoredSum / legStoredN : null,
      avgFairProb: legFairN > 0 ? legFairSum / legFairN : null,
    },
    verdict,
  };
}
