/**
 * Panel backtest model Poisson vs pasar.
 *
 * Menjawab pertanyaan yang tidak bisa dijawab hit-rate: apakah
 * probabilitas model lebih akurat daripada probabilitas pasar pada
 * pertandingan yang sama? Model dinilai dari prior musim lalu terhadap
 * hasil musim ini (tanpa look-ahead), pasar dari snapshot terakhir
 * sebelum kick-off. Vonis di panel ini kata per kata dari server.
 */
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Crosshair, FlaskConical } from "lucide-react";
import type { ModelBacktestReportData } from "@/api/parlay-hooks";

function fmt(value: number, digits = 3): string {
  return Number.isFinite(value) ? value.toFixed(digits) : "—";
}

function pctSigned(value: number): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${(value * 100).toFixed(2)}%`;
}

export function ModelBacktestPanel({
  data,
  isLoading,
}: {
  data?: ModelBacktestReportData;
  isLoading: boolean;
}) {
  const report = data?.report;
  const vsMarket = report?.oneX2.vsMarket ?? null;
  const skillGood = vsMarket != null && vsMarket.skill > 0 && (vsMarket.tStat ?? 0) >= 2;
  const skillBad = vsMarket != null && vsMarket.skill <= 0;

  return (
    <Card className="shadow-none">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <FlaskConical className="h-4 w-4 text-primary" />
          Backtest Model vs Pasar
          {report && (
            <Badge variant="secondary" className="ml-1 font-normal">
              n={report.samples} pertandingan
            </Badge>
          )}
        </CardTitle>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Model Poisson dinilai dari statistik musim 2025-26 (prior, tanpa melihat hasil) terhadap
          pertandingan 2026-27 yang sudah selesai. Pembandingnya adalah probabilitas pasar dari
          snapshot odds terakhir sebelum kick-off. Skill positif berarti model lebih akurat dari pasar.
        </p>
        {data?.statsProvenance && (
          data.statsProvenance.source === "snapshot" ? (
            <p className="text-xs leading-relaxed text-emerald-700">
              Statistik prior dibaca <strong>point-in-time</strong> dari snapshot per{" "}
              {new Date(data.statsProvenance.asOf).toLocaleDateString("id-ID")} ({data.statsProvenance.snapshotRows} tim) —
              tidak tercemar perubahan data sesudahnya.
            </p>
          ) : (
            <p className="text-xs leading-relaxed text-amber-700">
              Catatan kejujuran: statistik prior masih dibaca dari tabel terkini (
              {data.statsProvenance.reason ?? "snapshot point-in-time belum tersedia"}), jadi angka ini
              belum sepenuhnya point-in-time. Snapshot mingguan sedang terkumpul; vonis dibaca ulang
              begitu cakupannya cukup.
            </p>
          )
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        {isLoading || !report ? (
          <div className="space-y-2">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : (
          <>
            <div
              className={`rounded-lg border p-3 text-sm leading-relaxed ${
                skillGood
                  ? "border-emerald-500/30 bg-emerald-500/5"
                  : skillBad
                    ? "border-red-500/30 bg-red-500/5"
                    : "border-amber-500/30 bg-amber-500/5"
              }`}
            >
              <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                <Crosshair className="h-3 w-3" /> Vonis
              </div>
              {report.verdict}
            </div>

            <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Skill vs pasar (log-loss)</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">
                  {vsMarket ? pctSigned(vsMarket.skill) : "—"}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {vsMarket
                    ? `t=${vsMarket.tStat != null ? vsMarket.tStat.toFixed(2) : "—"} · n=${vsMarket.n} vs pasar`
                    : "pasar tidak tersedia"}
                </div>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Log-loss model (1X2)</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">{fmt(report.oneX2.modelLogLoss)}</div>
                <div className="text-[11px] text-muted-foreground">
                  pasar {vsMarket ? fmt(vsMarket.marketLogLoss) : "—"} · makin kecil makin akurat
                </div>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Kalibrasi (ECE)</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">
                  {report.calibrationEce != null ? `${(report.calibrationEce * 100).toFixed(1)} poin` : "—"}
                </div>
                <div className="text-[11px] text-muted-foreground">target ≤ 5 poin</div>
              </div>
              <div className="rounded-lg border border-border bg-muted/30 p-3">
                <div className="text-[10px] uppercase tracking-wider text-muted-foreground">Ketepatan argmax 1X2</div>
                <div className="mt-1 text-lg font-semibold tabular-nums">
                  {(report.oneX2.argmaxHitRate * 100).toFixed(1)}%
                </div>
                <div className="text-[11px] text-muted-foreground">konteks saja — bukan bukti nilai betting</div>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Liga</th>
                    <th className="py-2 pr-3 font-medium">n</th>
                    <th className="py-2 pr-3 font-medium">Log-loss model</th>
                    <th className="py-2 font-medium">Skill vs pasar</th>
                  </tr>
                </thead>
                <tbody>
                  {report.byLeague.map((row) => (
                    <tr key={row.league} className="border-b border-border/50">
                      <td className="py-2 pr-3">{row.league}</td>
                      <td className="py-2 pr-3 tabular-nums">{row.n}</td>
                      <td className="py-2 pr-3 tabular-nums">{fmt(row.modelLogLoss)}</td>
                      <td className="py-2 tabular-nums">
                        {row.vsMarket
                          ? `${pctSigned(row.vsMarket.skill)} (t=${row.vsMarket.tStat != null ? row.vsMarket.tStat.toFixed(2) : "—"})`
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Peluruhan prior per bulan
                </div>
                <table className="w-full text-sm">
                  <tbody>
                    {report.byPeriod.map((row) => (
                      <tr key={row.period} className="border-b border-border/50">
                        <td className="py-1.5 pr-3">{row.period}</td>
                        <td className="py-1.5 pr-3 tabular-nums">n={row.n}</td>
                        <td className="py-1.5 tabular-nums">
                          {row.vsMarket ? pctSigned(row.vsMarket.skill) : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  Skill yang memburuk dari bulan ke bulan = prior musim lalu makin basi. Skill yang
                  sudah buruk sejak bulan pertama = masalah di modelnya.
                </p>
              </div>
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Eksperimen kalibrasi parameter
                </div>
                <div className="rounded-lg border border-border bg-muted/30 p-3 text-sm leading-relaxed">
                  <p>
                    Bawaan: bobot xG {data.calibration.defaultParams.xgWeight} · shrinkage K=
                    {data.calibration.defaultParams.shrinkK}. Separuh sampel awal memilih kombinasi
                    (latih n={data.calibration.trainN}), separuh akhir menghakiminya (validasi n=
                    {data.calibration.validationN}).
                  </p>
                  <p className="mt-2">
                    {data.calibration.bestParams
                      ? `Terbaik di latih: bobot xG ${data.calibration.bestParams.xgWeight} · K=${data.calibration.bestParams.shrinkK} (skill latih ${data.calibration.bestTrainSkill != null ? pctSigned(data.calibration.bestTrainSkill) : "—"}; validasi ${data.calibration.bestValidation ? pctSigned(data.calibration.bestValidation.skill) : "—"} vs bawaan ${data.calibration.defaultValidation ? pctSigned(data.calibration.defaultValidation.skill) : "—"}). `
                      : ""}
                    {data.calibration.note}
                  </p>
                  <Badge
                    variant="secondary"
                    className={data.calibration.adoptionJustified ? "mt-2 bg-emerald-500/15 text-emerald-600" : "mt-2"}
                  >
                    {data.calibration.adoptionJustified
                      ? "Adopsi parameter baru terjustifikasi"
                      : "Parameter bawaan dipertahankan"}
                  </Badge>
                </div>
              </div>
            </div>

            <div>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Eksperimen informasi: apakah form musim berjalan yang hilang?
              </div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Varian informasi</th>
                    <th className="py-2 pr-3 font-medium">Log-loss</th>
                    <th className="py-2 font-medium">Skill vs pasar</th>
                  </tr>
                </thead>
                <tbody>
                  {data.infoVariants.map((variant) => (
                    <tr key={variant.key} className="border-b border-border/50">
                      <td className="py-2 pr-3">{variant.label}</td>
                      <td className="py-2 pr-3 tabular-nums">{fmt(variant.modelLogLoss)}</td>
                      <td className="py-2 tabular-nums">
                        {variant.vsMarket
                          ? `${pctSigned(variant.vsMarket.skill)} (t=${variant.vsMarket.tStat != null ? variant.vsMarket.tStat.toFixed(2) : "—"})`
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                Form musim berjalan direkonstruksi hanya dari pertandingan yang kick-off-nya lebih
                dulu (tanpa melihat ke depan), dari skor final di database sendiri. Ketiga varian
                memakai sampel pertandingan yang sama persis — yang berubah hanya informasinya.
                Bila varian campuran menutup celah ke pasar, itulah bukti jalur live (yang memang
                memakai statistik musim berjalan) lebih kuat daripada angka vonis prior-only di atas.
              </p>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Model vs pasar di luar 1X2
                </div>
                <table className="w-full text-sm">
                  <tbody>
                    <tr className="border-b border-border/50">
                      <td className="py-1.5 pr-3">Over 2.5</td>
                      <td className="py-1.5 tabular-nums">
                        {report.over25VsMarket
                          ? `${pctSigned(report.over25VsMarket.skill)} (t=${report.over25VsMarket.tStat != null ? report.over25VsMarket.tStat.toFixed(2) : "—"}, n=${report.over25VsMarket.n})`
                          : "snapshot pasar tidak tersedia"}
                      </td>
                    </tr>
                    <tr className="border-b border-border/50">
                      <td className="py-1.5 pr-3">BTTS</td>
                      <td className="py-1.5 tabular-nums">
                        {report.bttsVsMarket
                          ? `${pctSigned(report.bttsVsMarket.skill)} (t=${report.bttsVsMarket.tStat != null ? report.bttsVsMarket.tStat.toFixed(2) : "—"}, n=${report.bttsVsMarket.n})`
                          : "snapshot pasar tidak tersedia"}
                      </td>
                    </tr>
                  </tbody>
                </table>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  Pasar 1X2 paling efisien; totals dan BTTS belum tentu. Skill positif di sini berarti
                  model mungkin punya ceruk — tetap butuh n dan t yang cukup sebelum dipercaya.
                </p>
              </div>
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Bobot campuran model ↔ pasar (1X2)
                </div>
                <div className="rounded-lg border border-border bg-muted/30 p-3 text-sm leading-relaxed">
                  <p>
                    Bobot model terbaik di data latih:{" "}
                    <strong>{data.blend.bestWeight != null ? data.blend.bestWeight.toFixed(2) : "—"}</strong>{" "}
                    (jalur live saat ini {data.blend.currentWeight.toFixed(2)}). Di validasi: campuran
                    terpilih log-loss {data.blend.bestValidationLogLoss != null ? data.blend.bestValidationLogLoss.toFixed(3) : "—"},
                    pasar murni {data.blend.marketOnlyValidationLogLoss != null ? data.blend.marketOnlyValidationLogLoss.toFixed(3) : "—"},
                    bobot live {data.blend.currentValidationLogLoss != null ? data.blend.currentValidationLogLoss.toFixed(3) : "—"}.
                  </p>
                  <p className="mt-2">{data.blend.note}</p>
                  <Badge
                    variant="secondary"
                    className={data.blend.modelAddsValue ? "mt-2 bg-emerald-500/15 text-emerald-600" : "mt-2"}
                  >
                    {data.blend.modelAddsValue ? "Model menambah nilai terukur" : "Nilai tambah model belum terbukti"}
                  </Badge>
                </div>
              </div>
            </div>

            <div>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Uji konfirmasi pasar gol (skill vs pasar)
              </div>
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                    <th className="py-2 pr-3 font-medium">Pasar</th>
                    <th className="py-2 pr-3 font-medium">Sampel penuh</th>
                    <th className="py-2 pr-3 font-medium">Paruh pertama</th>
                    <th className="py-2 pr-3 font-medium">Paruh kedua</th>
                    <th className="py-2 font-medium">Varian prior+form</th>
                  </tr>
                </thead>
                <tbody>
                  {data.binaryValidation.map((row) => {
                    const cell = (m: { skill: number; tStat: number | null } | null) =>
                      m ? `${pctSigned(m.skill)} (t=${m.tStat != null ? m.tStat.toFixed(2) : "—"})` : "—";
                    return (
                      <tr key={row.key} className="border-b border-border/50">
                        <td className="py-2 pr-3">{row.label}</td>
                        <td className="py-2 pr-3 tabular-nums">{cell(row.full)}</td>
                        <td className="py-2 pr-3 tabular-nums">{cell(row.firstHalf)}</td>
                        <td className="py-2 pr-3 tabular-nums">{cell(row.secondHalf)}</td>
                        <td className="py-2 tabular-nums">{cell(row.blendedFull)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                Edge yang asli muncul di kedua paruh dan bertahan saat informasi diperkaya. Edge yang
                hanya hidup di satu paruh adalah keberuntungan sampel penemuan — belum boleh mengubah
                perilaku jalur live.
              </p>
            </div>

            <div>
              <div className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Asian Handicap & cakupan lima pasaran
              </div>
              <p className="mb-2 text-sm">
                AH (cover kandang, line konsensus):{" "}
                {data.ahValidation.full
                  ? `penuh ${pctSigned(data.ahValidation.full.skill)} (t=${data.ahValidation.full.tStat != null ? data.ahValidation.full.tStat.toFixed(2) : "—"}, n=${data.ahValidation.full.n}) · paruh 1 ${data.ahValidation.firstHalf ? pctSigned(data.ahValidation.firstHalf.skill) : "—"} · paruh 2 ${data.ahValidation.secondHalf ? pctSigned(data.ahValidation.secondHalf.skill) : "—"}`
                  : "snapshot AH tidak tersedia pada sampel ini"}
              </p>
              <table className="w-full text-sm">
                <tbody>
                  {data.marketCoverage.map((row) => (
                    <tr key={row.market} className="border-b border-border/50 align-top">
                      <td className="py-1.5 pr-3 whitespace-nowrap">{row.market}</td>
                      <td className="py-1.5 pr-3 whitespace-nowrap">
                        <Badge variant="secondary" className={row.status === "teruji" ? "bg-emerald-500/15 text-emerald-600" : "bg-amber-500/15 text-amber-600"}>
                          {row.status}
                        </Badge>
                      </td>
                      <td className="py-1.5 text-[12px] text-muted-foreground">{row.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <p className="text-[11px] leading-relaxed text-muted-foreground">
              Cakupan: {data.fixturesTotal} pertandingan selesai · {data.skippedNoStats} dilewati karena
              statistik prior salah satu tim tidak ada (mis. tim promosi) · {data.skippedNoMarket} tanpa
              snapshot pasar pra-pertandingan · {data.oddsRowsLoaded} baris odds dimuat (integritas
              paginasi). Over 2.5 log-loss {fmt(report.over25.logLoss)} · BTTS{" "}
              {fmt(report.btts.logLoss)}. Diperbarui {new Date(data.generatedAt).toLocaleString("id-ID")}.
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}
