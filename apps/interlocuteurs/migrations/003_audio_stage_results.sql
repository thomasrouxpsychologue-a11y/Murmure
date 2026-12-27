create table if not exists audio_stage_results (
  sub text not null,
  upload_id text not null,
  result_key text not null,
  payload text not null,
  primary key (sub, upload_id, result_key)
);

create table if not exists audio_stage_speakers (
  sub text not null,
  upload_id text not null,
  name text not null,
  pcm bytea not null,
  primary key (sub, upload_id, name)
);
