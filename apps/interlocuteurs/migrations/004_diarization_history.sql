create table if not exists diarization_history (
  sub text not null,
  id text not null,
  title text not null,
  started_at timestamptz not null,
  method text not null,
  precision_engine boolean not null default false,
  duration_sec double precision not null default 0,
  speakers_json text not null,
  segment_count integer not null default 0,
  payload text not null,
  revision integer not null default 1,
  transfer_id text not null,
  saved_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (sub, id)
);

create index if not exists diarization_history_sub_started
  on diarization_history (sub, started_at desc, id desc);

create table if not exists diarization_history_uploads (
  sub text not null,
  transfer_id text not null,
  chunk_index integer not null,
  bytes bytea not null,
  created_at timestamptz not null default now(),
  primary key (sub, transfer_id, chunk_index)
);
