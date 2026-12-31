/**
 * Server-only SQL. Postgres when DATABASE_URL is set (published app);
 * PGlite locally. Never log DATABASE_URL.
 *
 * Read DATABASE_URL on every call (not once at module load) so serverless
 * cold starts always see the platform-injected value. Apply migrations at
 * runtime when Postgres is used — host builds can skip migrate if the URL
 * was unset during `next build`. Migration SQL is embedded so the runtime
 * bundle does not depend on a cwd `migrations/` folder.
 */
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";
import { databaseFullError, DiarizeError } from "./diarize-error";

const published = () => (process.env.CURSOR_APP_ID?.trim() ?? "") !== "";

function databaseUrl(): string {
  return process.env.DATABASE_URL?.trim() ?? "";
}

/** Keep in sync with migrations/001_audio_stage.sql (additive only). */
const EMBEDDED_MIGRATIONS: { name: string; sql: string }[] = [
  {
    name: "001_audio_stage.sql",
    sql: `create table if not exists audio_stage_uploads (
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
  on audio_stage_uploads (created_at);`,
  },
  {
    name: "002_audio_stage_meta.sql",
    sql: `alter table audio_stage_uploads add column if not exists kind text;
alter table audio_stage_uploads add column if not exists meta_json text;`,
  },
  {
    name: "003_audio_stage_results.sql",
    sql: `create table if not exists audio_stage_results (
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
);`,
  },
  {
    name: "004_diarization_history.sql",
    sql: `create table if not exists diarization_history (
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
);`,
  },
  {
    name: "005_diarization_markdown.sql",
    sql: `create table if not exists diarization_markdown (
  sub text not null,
  id text not null,
  filename text not null,
  content text not null,
  size_bytes integer not null default 0,
  revision integer not null default 1,
  updated_at timestamptz not null default now(),
  primary key (sub, id),
  foreign key (sub, id) references diarization_history (sub, id) on delete cascade
);`,
  },
  {
    name: "006_plaud_link.sql",
    sql: `create table if not exists plaud_oauth_clients (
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
);`,
  },
];

const cache = globalThis as unknown as {
  dbPool?: pg.Pool;
  dbLocal?: Promise<PGlite>;
  pgMigrated?: Promise<void>;
};

export const MISSING_DB_MESSAGE =
  "Stockage temporaire audio non configuré sur le serveur. L’import est indisponible pour le moment.";

function missingDb(): DiarizeError {
  return new DiarizeError(MISSING_DB_MESSAGE, 503, false, "no_database");
}

async function applyPostgresMigrations(pool: pg.Pool): Promise<void> {
  // Cold starts usually find the schema in place: skip the lock then.
  try {
    const done = new Set((await pool.query<{ name: string }>("select name from schema_migrations")).rows.map((r) => r.name));
    if (EMBEDDED_MIGRATIONS.every((f) => done.has(f.name))) return;
  } catch (err) {
    if ((err as { code?: string }).code !== "42P01") throw err;
  }
  const client = await pool.connect();
  try {
    // One transaction + xact lock: safe behind a transaction pooler.
    await client.query("begin");
    try {
      await client.query("set local lock_timeout = '15s'");
      await client.query("select pg_advisory_xact_lock(7272741)");
      await client.query(
        "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
      );
      const done = new Set(
        (await client.query<{ name: string }>("select name from schema_migrations")).rows.map(
          (r) => r.name,
        ),
      );
      for (const file of EMBEDDED_MIGRATIONS.filter((f) => !done.has(f.name))) {
        await client.query(file.sql);
        await client.query("insert into schema_migrations (name) values ($1)", [file.name]);
      }
      await client.query("commit");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

function newPool(url: string): pg.Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: 5,
    connectionTimeoutMillis: 6_000,
    idleTimeoutMillis: 10_000,
    query_timeout: 20_000,
  });
  // An idle client dropped by the server must not crash the process.
  pool.on("error", (err) => console.warn("stage db idle client error", err.message));
  return pool;
}

async function ensurePostgresReady(): Promise<pg.Pool> {
  const url = databaseUrl();
  if (!url) throw missingDb();
  cache.dbPool ??= newPool(url);
  cache.pgMigrated ??= applyPostgresMigrations(cache.dbPool).catch((error: unknown) => {
    cache.pgMigrated = undefined;
    throw error;
  });
  await cache.pgMigrated;
  return cache.dbPool;
}

function isTransientDbError(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return (
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "08000", "08004", "55P03", "57P01", "57P02", "57P03", "08006", "08003", "08001", "53300", "40001", "40P01"].includes(e?.code ?? "") ||
    /Connection terminated|timeout exceeded when trying to connect|Query read timeout|Client has encountered a connection error|socket hang up|Connection refused|server closed the connection/i.test(e?.message ?? "")
  );
}

/** Whether the database refused a write for lack of space. */
export function isDiskFull(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  return (
    e?.code === "53100" ||
    /could not extend file|(project|cluster|branch) size limit|no space left on device|disk quota exceeded|storage (quota|limit) (has been )?exceeded/i.test(e?.message ?? "")
  );
}

export async function sql<T = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  try {
    return await query<T>(text, params);
  } catch (err) {
    if (!isDiskFull(err)) throw err;
    console.error("database full", err instanceof Error ? err.message : err);
    throw databaseFullError();
  }
}

async function query<T>(text: string, params: unknown[]): Promise<T[]> {
  const url = databaseUrl();
  if (url !== "") {
    const started = Date.now();
    for (let attempt = 0; ; attempt++) {
      try {
        const pool = await ensurePostgresReady();
        return (await pool.query(text, params)).rows as T[];
      } catch (err) {
        if (!isTransientDbError(err)) throw err;
        if (attempt >= 3 || Date.now() - started > 12_000) {
          console.error("stage db unavailable", err instanceof Error ? err.message : err);
          throw new DiarizeError("Stockage temporaire audio momentanément indisponible.", 503, true, "database");
        }
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
  }
  const building =
    process.env.npm_lifecycle_event === "build" ||
    process.env.NEXT_PHASE === "phase-production-build";
  if (published() && !building) {
    throw missingDb();
  }
  cache.dbLocal ??= startLocal().catch((error: unknown) => {
    cache.dbLocal = undefined;
    throw error;
  });
  return (await (await cache.dbLocal).query<T>(text, params)).rows;
}

export function stageDbBackend(): "postgres" | "pglite" | "none" {
  return databaseUrl() ? "postgres" : published() ? "none" : "pglite";
}

/** Probe shared staging DB (Postgres or local PGlite). */
export async function probeStageDb(): Promise<{
  ready: boolean;
  backend: "postgres" | "pglite" | "none";
  detail?: string;
}> {
  try {
    if (databaseUrl()) {
      await sql(`select 1 as ok from audio_stage_uploads limit 0`);
      await sql(`select 1 as ok from audio_stage_results limit 0`);
      return { ready: true, backend: "postgres" };
    }
    if (published()) {
      return {
        ready: false,
        backend: "none",
        detail: "DATABASE_URL manquante sur l’hôte publié",
      };
    }
    await sql(`select 1 as ok from audio_stage_uploads limit 0`);
    await sql(`select 1 as ok from audio_stage_results limit 0`);
    return { ready: true, backend: "pglite" };
  } catch (err) {
    return {
      ready: false,
      backend: databaseUrl() ? "postgres" : published() ? "none" : "pglite",
      detail: (err instanceof Error ? err.message : "échec").replace(/postgres(ql)?:\/\/\S+/gi, "postgres://…").slice(0, 180),
    };
  }
}

async function startLocal(): Promise<PGlite> {
  const db = new PGlite(
    process.env.NODE_ENV === "production" ? undefined : ".pglite",
  );
  try {
    await db.exec(
      "create table if not exists schema_migrations (name text primary key)",
    );
    const done = new Set(
      (
        await db.query<{ name: string }>("select name from schema_migrations")
      ).rows.map((r) => r.name),
    );
    for (const file of EMBEDDED_MIGRATIONS.filter((f) => !done.has(f.name))) {
      await db.transaction(async (tx) => {
        await tx.exec(file.sql);
        await tx.query("insert into schema_migrations (name) values ($1)", [
          file.name,
        ]);
      });
    }
    return db;
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}
