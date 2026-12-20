alter table audio_stage_uploads add column if not exists kind text;
alter table audio_stage_uploads add column if not exists meta_json text;
