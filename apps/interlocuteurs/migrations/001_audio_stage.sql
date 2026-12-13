create table if not exists audio_stage_uploads (
  sub text not null,
  upload_id text not null,
  chunk_total integer not null,
  filename text,
  mime text,
  created_at timestamptz not null default now(),
  primary key (sub, upload_id)
);

create table if not exists audio_stage_parts (
  sub text not null,
  upload_id text not null,
  chunk_index integer not null,
  bytes bytea not null,
  primary key (sub, upload_id, chunk_index)
);

create index if not exists audio_stage_uploads_created_at
  on audio_stage_uploads (created_at);