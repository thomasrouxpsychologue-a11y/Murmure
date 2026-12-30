create table if not exists diarization_markdown (
  sub text not null,
  id text not null,
  filename text not null,
  content text not null,
  size_bytes integer not null default 0,
  revision integer not null default 1,
  updated_at timestamptz not null default now(),
  primary key (sub, id),
  foreign key (sub, id) references diarization_history (sub, id) on delete cascade
);
