alter table audio_stage_uploads add column if not exists session_json text;

create table if not exists audio_stage_leases (
  sub text not null,
  upload_id text not null,
  result_key text not null,
  owner text not null,
  expires_at timestamptz not null,
  primary key (sub, upload_id, result_key)
);
