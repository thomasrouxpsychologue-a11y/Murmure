create table if not exists plaud_oauth_clients (
  redirect_uri text primary key,
  client_id text not null,
  created_at timestamptz not null default now()
);

create table if not exists plaud_oauth_pending (
  state text primary key,
  sub text not null,
  verifier text not null,
  redirect_uri text not null,
  return_path text not null,
  created_at timestamptz not null default now()
);

create table if not exists plaud_links (
  sub text primary key,
  access_token text not null,
  refresh_token text,
  expires_at timestamptz not null,
  client_id text not null,
  account_label text,
  updated_at timestamptz not null default now()
);

create table if not exists plaud_pulls (
  sub text not null,
  upload_id text not null,
  file_id text not null,
  filename text not null,
  mime text not null,
  size_bytes bigint not null,
  slice_bytes integer not null,
  chunk_total integer not null,
  streamed boolean not null default false,
  download_url text not null,
  staged_until integer not null default 0,
  created_at timestamptz not null default now(),
  primary key (sub, upload_id)
);
