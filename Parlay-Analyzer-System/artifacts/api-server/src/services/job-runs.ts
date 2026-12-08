/**
 * Jejak permanen pekerjaan terjadwal (automation_job_runs).
 *
 * Audit alur 8 Des 2026: ringkasan run analyze & notify-parlay hanya
 * hidup di badan respons cron-job.org dan log Vercel — keduanya cepat
 * hilang, sehingga "nol prediksi/tiket hari ini" tidak bisa dibedakan
 * dari "job-nya tidak jalan sama sekali". Setiap run kini menulis satu
 * baris ringkasan ke database. Kegagalan menulis jejak TIDAK PERNAH
 * menggagalkan pekerjaan utamanya; ia hanya dicatat di log.
 */
import { supabase as defaultSupabase } from "../lib/supabase-client";
import { logger } from "../lib/logger";

type SupabaseLike = typeof defaultSupabase;

export interface JobRunRecord {
  job: string;
  source?: string;
  status: string;
  summary?: Record<string, unknown>;
  error?: string | null;
  startedAt?: Date;
  finishedAt?: Date;
}

export async function recordJobRun(
  record: JobRunRecord,
  client?: SupabaseLike,
): Promise<boolean> {
  const supabase = client ?? defaultSupabase;
  if (!supabase) return false;
  try {
    const { error } = await supabase.from("automation_job_runs").insert({
      job: record.job,
      source: record.source ?? null,
      status: record.status,
      summary: record.summary ?? {},
      error: record.error ?? null,
      started_at: record.startedAt?.toISOString() ?? null,
      finished_at: (record.finishedAt ?? new Date()).toISOString(),
    });
    if (error) throw error;
    return true;
  } catch (err) {
    logger.warn({ err, job: record.job }, "[JOB-RUNS] Gagal menulis jejak run (pekerjaan utama tidak terpengaruh)");
    return false;
  }
}

/** Status run dari ringkasan analyze: ada hasil, kosong, atau gagal. */
export function analyzeRunStatus(summary: Record<string, unknown> | null | undefined): string {
  if (!summary) return "failed";
  const analysed = Number(summary["analysed"] ?? summary["analyzed"] ?? 0);
  return analysed > 0 ? "completed" : "empty";
}
