-- Observabilitas alur (audit 8 Des 2026):
-- 1) Pencatatan tiket sebelumnya menempel pada keberhasilan kirim
--    Telegram — tiket yang gagal terkirim tidak pernah tercatat dan
--    kegagalannya tidak meninggalkan jejak apa pun di database.
--    Kolom delivery_status memisahkan "tiket tersusun & tercatat"
--    dari "tiket terkirim": nilai 'sent' | 'manual' terhitung resmi
--    di laporan live; 'send_failed' | 'not_configured' tercatat
--    sebagai snapshot tetapi dikeluarkan dari statistik dan dihitung
--    terbuka. Baris lama NULL = warisan (tercatat hanya saat terkirim).
alter table public.parlays add column if not exists delivery_status text;
alter table public.parlays add column if not exists delivery_reason text;

-- 2) Ringkasan run pekerjaan terjadwal (analyze, notify-parlay, ...)
--    sebelumnya hanya hidup di respons cron-job.org / log Vercel dan
--    hilang tanpa jejak; "nol prediksi hari ini" tidak bisa dibedakan
--    dari "job tidak jalan". Tabel ini adalah jejak permanennya.
create table if not exists public.automation_job_runs (
  id bigserial primary key,
  job text not null,
  source text,
  status text not null,
  summary jsonb not null default '{}'::jsonb,
  error text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists automation_job_runs_job_created_idx
  on public.automation_job_runs (job, created_at desc);
