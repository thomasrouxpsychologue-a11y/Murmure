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
];

const cache = globalThis as unknown as {
  dbPool?: pg.Pool;
  dbLocal?: Promise<PGlite>;
  pgMigrated?: Promise<void>;
};

async function applyPostgresMigrations(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("set lock_timeout = '60s'");
    await client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    const done = new Set(
      (
        await client.query<{ name: string }>("select name from schema_migrations")
      ).rows.map((r) => r.name),
    );
    for (const file of EMBEDDED_MIGRATIONS.filter((f) => !done.has(f.name))) {
      await client.query("begin");
      try {
        await client.query(file.sql);
        await client.query("insert into schema_migrations (name) values ($1)", [
          file.name,
        ]);
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw error;
      }
    }
  } finally {
    client.release();
  }
}

async function ensurePostgresReady(): Promise<pg.Pool> {
  const url = databaseUrl();
  if (!url) {
    throw new Error(
      "Base staging audio indisponible (DATABASE_URL manquante). Republiez l’app avec cursor-app.json database=postgres.",
    );
  }
  cache.dbPool ??= new pg.Pool({ connectionString: url, max: 5 });
  cache.pgMigrated ??= applyPostgresMigrations(cache.dbPool).catch(
    (error: unknown) => {
      cache.pgMigrated = undefined;
      throw error;
    },
  );
  await cache.pgMigrated;
  return cache.dbPool;
}

export async function sql<T = Record<string, unknown>>(
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  const url = databaseUrl();
  if (url !== "") {
    const pool = await ensurePostgresReady();
    return (await pool.query(text, params)).rows as T[];
  }
  const building =
    process.env.npm_lifecycle_event === "build" ||
    process.env.NEXT_PHASE === "phase-production-build";
  if (published() && !building) {
    throw new Error(
      "Base staging audio indisponible (DATABASE_URL manquante). Republiez l’app avec cursor-app.json database=postgres.",
    );
  }
  cache.dbLocal ??= startLocal().catch((error: unknown) => {
    cache.dbLocal = undefined;
    throw error;
  });
  return (await (await cache.dbLocal).query<T>(text, params)).rows;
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
    return { ready: true, backend: "pglite" };
  } catch (err) {
    return {
      ready: false,
      backend: databaseUrl() ? "postgres" : published() ? "none" : "pglite",
      detail: err instanceof Error ? err.message.slice(0, 180) : "échec",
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
