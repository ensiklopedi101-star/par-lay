/**
 * Penjaga blok statistik saat ingest (POST /stats/ingest).
 *
 * Produksi 8 Des 2026: blok stats_team_form Serie A/Bundesliga 2026-27
 * tersimpan dengan kolom tertukar — `GF` berisi selisih gol bertanda
 * ("-7"), `GA` berisi urutan hasil ("W L L"), `GD` berisi Last-6,
 * `CS` berisi xG ("1.40"), `PPG` berisi BTTS% ("64%"), `Pts` berisi
 * PPG ("2.36"). Blok seperti itu LOLOS validasi bentuk lama (semua
 * metrik yang diharapkan "ada"), tersimpan diam-diam, lalu ditolak
 * gerbang kewajaran analisis — dua layar pun berbeda cerita selama
 * berminggu-minggu. Ekstensi saat ini mengirim payload yang benar;
 * penjaga ini memastikan penulisan korup berikutnya GAGAL TERLIHAT
 * di titik masuk, bukan ditemukan berminggu-minggu kemudian.
 *
 * Prinsip: hanya menolak yang secara struktural mustahil, bukan yang
 * sekadar tidak biasa. Nilai sah yang tampak ekstrem (GD negatif,
 * xGD "-1.02", "Home Advantage" "+114%") harus tetap lolos.
 */

function isMeaningful(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "string") return value.trim().length > 0 && value.trim() !== "-";
  if (typeof value === "number") return Number.isFinite(value);
  return false;
}

/** Parse nilai yang SELURUHNYA angka ("+16", "-1", "2.36"); null bila bukan. */
function pureNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function allowsNegative(metric: string): boolean {
  const m = metric.toLowerCase();
  return m.includes("gd") || m.includes("advantage") || m.includes("actual");
}

const RECORD_LIKE = /^\d+\s*-\s*\d+\s*-\s*\d+$/; // "3-1-2" (rekor W-D-L HT)

/**
 * Pemeriksaan umum semua blok: angka negatif di metrik yang tidak
 * boleh negatif, dan persentase kejadian di atas 100%. Selaras dengan
 * hasSaneStatValues di gerbang analisis — yang mustahil di sana tidak
 * boleh tersimpan di sini.
 */
function detectGenericCorruption(
  statData: Record<string, unknown>,
): string | null {
  for (const [metric, value] of Object.entries(statData)) {
    if (!isMeaningful(value) || typeof value !== "string") continue;
    if (RECORD_LIKE.test(value.trim())) continue;
    const negativeAllowed = allowsNegative(metric);

    const percentages = [...value.matchAll(/(-?\d+(?:\.\d+)?)\s*%/g)].map((m) => Number(m[1]));
    for (const pct of percentages) {
      if (!negativeAllowed && pct < 0) return `metrik "${metric}" berisi persentase negatif "${value}"`;
      if (!negativeAllowed && pct > 100) return `metrik "${metric}" berisi persentase di atas 100% "${value}"`;
    }

    if (!negativeAllowed && percentages.length === 0) {
      const numbers = [...value.matchAll(/[-+]?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
      if (numbers.some((n) => Number.isFinite(n) && n < 0)) {
        return `metrik "${metric}" berisi angka negatif "${value}"`;
      }
    }
  }
  return null;
}

const FORM_PERCENT_METRICS = ["CS", "FTS", "BTTS", "Over 2.5"];
const FORM_INTEGER_METRICS = ["MP", "W", "D", "L", "GF", "GA", "GD", "Pts"];

/**
 * Pemeriksaan struktural khusus stats_team_form. Tabel form FootyStats
 * adalah satu kesatuan: Pts HARUS sama dengan 3·W + D, PPG = Pts/MP,
 * GD = GF − GA, dan hitungan "Last 6" harus cocok dengan W/D/L. Blok
 * tertukar kolom tidak bisa memenuhi persamaan ini; payload sah selalu
 * memenuhinya (terverifikasi pada payload ekstensi Serie A 2026-27 dan
 * baris sehat 2025-26).
 */
function detectFormCorruption(statData: Record<string, unknown>): string | null {
  for (const metric of FORM_INTEGER_METRICS) {
    const value = statData[metric];
    if (!isMeaningful(value)) continue;
    const parsed = pureNumber(value);
    if (parsed === null) {
      return `stats_team_form.${metric} bukan angka ("${String(value)}") — kemungkinan kolom tertukar`;
    }
    if (!Number.isInteger(parsed)) {
      return `stats_team_form.${metric} bukan bilangan bulat ("${String(value)}") — kemungkinan kolom tertukar`;
    }
    if (metric !== "GD" && parsed < 0) {
      return `stats_team_form.${metric} negatif ("${String(value)}") — kemungkinan kolom tertukar`;
    }
  }

  for (const metric of FORM_PERCENT_METRICS) {
    const value = statData[metric];
    if (!isMeaningful(value) || typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!/^\d+(?:\.\d+)?%$/.test(trimmed)) {
      return `stats_team_form.${metric} bukan persentase ("${trimmed}") — kemungkinan kolom tertukar`;
    }
  }

  const num = (metric: string) => pureNumber(statData[metric]);
  const mp = num("MP"), w = num("W"), d = num("D"), l = num("L");
  const gf = num("GF"), ga = num("GA"), gd = num("GD");
  const pts = num("Pts"), ppg = pureNumber(statData["PPG"]);

  if (isMeaningful(statData["PPG"])) {
    if (ppg === null) {
      return `stats_team_form.PPG bukan angka ("${String(statData["PPG"])}") — kemungkinan kolom tertukar`;
    }
    if (ppg < 0 || ppg > 3) {
      return `stats_team_form.PPG di luar rentang 0–3 ("${String(statData["PPG"])}")`;
    }
  }
  if (pts !== null && w !== null && d !== null && pts !== 3 * w + d) {
    return `stats_team_form tidak konsisten: Pts=${pts} tetapi 3·W+D=${3 * w + d} (W=${w}, D=${d}) — kemungkinan kolom tertukar`;
  }
  if (gd !== null && gf !== null && ga !== null && gd !== gf - ga) {
    return `stats_team_form tidak konsisten: GD=${gd} tetapi GF−GA=${gf - ga} (GF=${gf}, GA=${ga}) — kemungkinan kolom tertukar`;
  }
  if (mp !== null && w !== null && d !== null && l !== null && w + d + l > mp) {
    return `stats_team_form tidak konsisten: W+D+L=${w + d + l} melebihi MP=${mp}`;
  }
  if (ppg !== null && pts !== null && mp !== null && mp > 0 && Math.abs(ppg - pts / mp) > 0.02) {
    return `stats_team_form tidak konsisten: PPG=${ppg} tetapi Pts/MP=${(pts / mp).toFixed(2)} — kemungkinan kolom tertukar`;
  }

  const last6 = statData["Last 6"];
  if (isMeaningful(last6) && typeof last6 === "string") {
    const tokens = last6.trim().split(/\s+/);
    if (!tokens.every((t) => /^[WDL]$/i.test(t))) {
      return `stats_team_form."Last 6" bukan urutan W/D/L ("${last6}")`;
    }
    if (mp !== null && tokens.length === mp && w !== null && d !== null && l !== null) {
      const count = (letter: string) => tokens.filter((t) => t.toUpperCase() === letter).length;
      if (count("W") !== w || count("D") !== d || count("L") !== l) {
        return `stats_team_form tidak konsisten: "Last 6" (${last6}) tidak cocok dengan W=${w}/D=${d}/L=${l}`;
      }
    }
  }
  return null;
}

/**
 * Kompetisi piala (domestik maupun Eropa) memakai skuad yang sama
 * dengan liga domestiknya, jadi baris di sana TIDAK boleh dianggap
 * "tim asing" oleh penjaga lintas-liga. Versi lama hanya mengenali
 * awalan uefa-/international-; slug seperti germany-dfb-pokal lolos
 * sebagai "liga domestik lain" dan bisa menahan ingest Bundesliga
 * untuk tim yang sama (kandidat penyebab 3 tim ter-skip, Des 2026).
 */
export function isCupCompetitionSlug(slug: string): boolean {
  const s = slug.toLowerCase();
  return s.startsWith("uefa-")
    || s.startsWith("international-")
    || /(cup|pokal|copa|taca|knvb|dfb|coupe)/.test(s);
}

/**
 * Kembalikan alasan penolakan bila blok korup/tertukar, atau null bila
 * boleh disimpan. Blok kosong/tidak bermakna dikembalikan null — itu
 * urusan validasi bentuk yang sudah ada, bukan penjaga ini.
 */
export function detectCorruptStatBlock(
  statType: string,
  statData: Record<string, unknown>,
): string | null {
  const meaningful = Object.values(statData).some(isMeaningful);
  if (!meaningful) return null;
  return detectGenericCorruption(statData)
    ?? (statType === "stats_team_form" ? detectFormCorruption(statData) : null);
}
