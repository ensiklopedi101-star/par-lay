-- Snapshot statistik tim mingguan, append-only (29 Nov 2026).
--
-- Mengapa: `team_season_stats` hanya menyimpan satu baris per tim/musim
-- yang ditimpa terus-menerus, jadi setiap backtest/evaluasi membaca
-- statistik versi hari ini untuk pertandingan masa lalu (kontaminasi
-- look-ahead). Tabel ini menyimpan salinan 11 blok statistik per tim
-- per pekan ISO, memungkinkan pembacaan point-in-time
-- ("statistik sebagaimana diketahui pada tanggal X") untuk kalibrasi
-- Fase C dan audit pembelajaran. Baris tidak pernah diubah setelah
-- ditulis; penulisan ulang pada pekan yang sama menimpa lewat upsert
-- pada kunci unik (satu snapshot resmi per tim per pekan).
create table if not exists public.team_stats_snapshots (
  id uuid primary key default gen_random_uuid(),
  league_slug text not null,
  season text not null,
  team_name text not null,
  team_key text not null,
  week_key text not null,
  snapshot_at timestamptz not null,
  source text not null,
  stats_xg jsonb,
  stats_fts jsonb,
  stats_btts jsonb,
  stats_goals_conceded jsonb,
  stats_goals_scored jsonb,
  stats_shots jsonb,
  stats_over_25 jsonb,
  stats_over_35 jsonb,
  stats_under jsonb,
  stats_team_form jsonb,
  stats_ht jsonb,
  created_at timestamptz not null default now(),
  unique (league_slug, season, team_key, week_key)
);

create index if not exists team_stats_snapshots_asof_idx
  on public.team_stats_snapshots (league_slug, season, snapshot_at desc);

alter table public.team_stats_snapshots enable row level security;
