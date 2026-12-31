/**
 * One budget for all temporary audio in the database: every import, cutting
 * session and export of every viewer. The same database keeps the history,
 * so temporary audio stops growing well before the database is full.
 */

import { DATABASE_ASSUMED_BYTES, sizeCap, STAGING_BUDGET_BYTES } from "./audio-limits";
import { sql, stageDbBackend } from "./db";
import { DiarizeError, isDatabaseFull, STAGING_FULL_CODE } from "./diarize-error";

const MIB = 1024 * 1024;
/** Share of the database kept free for history and for the database's own overhead. */
const RESERVE_SHARE = 0.25;
/** How long, and for how many bytes written here, one measure of the usage holds. */
const MEASURE_MS = 3_000;
const MEASURE_BYTES = 8 * MIB;
const CAPACITY_MS = 60_000;
/** Idle time after which a session gives way: the same viewer's first, then anyone's. */
const OWN_IDLE_MS = 2 * 60_000;
const OTHER_IDLE_MS = 20 * 60_000;
const RECLAIM_MS = 4_000;
/**
 * Counted for each open session on top of its bytes. Any number of
 * sessions may be open, and this keeps very many tiny ones within the budget.
 */
export const SESSION_OVERHEAD_BYTES = 256 * 1024;

type State = {
  used: number;
  since: number;
  at: number;
  measuring: Promise<void> | null;
  budget: number;
  budgetAt: number;
  override?: number;
  idle?: { own: number; other: number };
  overhead?: number;
};
const state: State = ((globalThis as { stageBudget?: State }).stageBudget ??= { used: 0, since: 0, at: 0, measuring: null, budget: STAGING_BUDGET_BYTES, budgetAt: 0 });

/** Lets audits fill the budget with small files. */
export function setStagingBudget(bytes: number | undefined, idle?: { own: number; other: number }, overhead = 0) {
  state.override = bytes;
  state.overhead = overhead;
  state.idle = idle;
  state.at = 0;
  state.budgetAt = 0;
}

const num = (v: unknown) => Number(v ?? 0) || 0;

/** Bytes counted for opening one more session. */
export function sessionOverhead(): number {
  return state.override !== undefined ? (state.overhead ?? 0) : SESSION_OVERHEAD_BYTES;
}

/** Bytes in a Postgres size setting such as "1024MB", "1GB" or a bare number of MiB. */
export function parseDbSize(raw: string | null | undefined): number {
  const m = raw?.trim().match(/^(\d+(?:\.\d+)?)\s*(kB|MB|GB|TB)?$/i);
  if (!m) return 0;
  const unit = { kb: 1024, mb: MIB, gb: 1024 * MIB, tb: 1024 * 1024 * MIB }[(m[2] ?? "MB").toLowerCase()]!;
  return Number(m[1]) * unit;
}

/** The budget that fits a database of `capacity` bytes of which `kept` are taken for good. */
export function budgetFor(capacity: number, kept: number): number {
  return Math.max(0, Math.min(STAGING_BUDGET_BYTES, Math.floor(capacity * (1 - RESERVE_SHARE) - kept)));
}

async function measureBudget(): Promise<number> {
  if (stageDbBackend() !== "postgres") return STAGING_BUDGET_BYTES;
  try {
    const [r] = await sql<{ cap: string | null; kept: string | number }>(
      `select current_setting('neon.max_cluster_size', true) as cap,
              (pg_database_size(current_database())
                - pg_total_relation_size('audio_stage_parts') - pg_total_relation_size('audio_stage_results')
                - pg_total_relation_size('audio_stage_speakers') - pg_total_relation_size('audio_stage_uploads'))::bigint as kept`,
    );
    return budgetFor(parseDbSize(r?.cap) || DATABASE_ASSUMED_BYTES, Math.max(0, num(r?.kept)));
  } catch {
    return STAGING_BUDGET_BYTES;
  }
}

export async function stagingBudget(): Promise<number> {
  if (state.override !== undefined) return state.override;
  if (Date.now() - state.budgetAt > CAPACITY_MS) {
    state.budget = await measureBudget();
    state.budgetAt = Date.now();
  }
  return state.budget;
}

async function measure(): Promise<void> {
  state.measuring ??= (async () => {
    const [r] = await sql<{ n: string | number }>(
      `select ((select coalesce(sum(octet_length(bytes)), 0) from audio_stage_parts)
             + (select coalesce(sum(pg_column_size(payload)), 0) from audio_stage_results)
             + (select coalesce(sum(octet_length(pcm)), 0) from audio_stage_speakers)
             + (select count(*) from audio_stage_uploads) * ${Math.floor(sessionOverhead())}::bigint)::bigint as n`,
    );
    state.used = num(r?.n);
    state.since = 0;
    state.at = Date.now();
  })().finally(() => (state.measuring = null));
  return state.measuring;
}

/** Bytes of temporary audio held now. */
export async function stagingUsed(fresh = false): Promise<number> {
  if (fresh || Date.now() - state.at > MEASURE_MS || state.since > MEASURE_BYTES) await measure();
  return state.used;
}

/** Forget the last measure after freeing audio. */
export function stagingFreed() {
  state.at = 0;
}

const viewerOf = (sub: string) => sub.replace(/^cut:/, "");

export async function freeSession(sub: string, id: string): Promise<void> {
  await sql(
    `with p as (delete from audio_stage_parts where sub = $1 and upload_id = $2),
          r as (delete from audio_stage_results where sub = $1 and upload_id = $2),
          s as (delete from audio_stage_speakers where sub = $1 and upload_id = $2)
     delete from audio_stage_uploads where sub = $1 and upload_id = $2`,
    [sub, id],
  );
  stagingFreed();
}

function fullError(budget: number, alone: boolean): DiarizeError {
  return new DiarizeError(
    alone
      ? `Cet enregistrement demande plus que l’espace temporaire disponible sur le serveur (${sizeCap(budget)}). Son audio temporaire a été effacé. Découpez-le en fichiers plus courts ou exportez-le en MP3 plus léger.`
      : `L’espace temporaire du serveur (${sizeCap(budget)} pour tous les traitements en cours) est plein. L’audio temporaire de ce traitement a été effacé. Attendez la fin des autres imports ou fermez les autres onglets de découpe, puis réessayez.`,
    507,
    false,
    STAGING_FULL_CODE,
    alone,
  );
}

/** Free several sessions at once. */
export async function freeSessions(list: { sub: string; upload_id: string }[]): Promise<void> {
  for (let i = 0; i < list.length; i += 200) {
    const some = list.slice(i, i + 200);
    const gone = `using unnest($1::text[], $2::text[]) as g(sub, upload_id) where t.sub = g.sub and t.upload_id = g.upload_id`;
    await sql(
      `with p as (delete from audio_stage_parts t ${gone}),
            r as (delete from audio_stage_results t ${gone}),
            s as (delete from audio_stage_speakers t ${gone})
       delete from audio_stage_uploads t ${gone}`,
      [some.map((r) => r.sub), some.map((r) => r.upload_id)],
    );
  }
  stagingFreed();
}

/** Free idle sessions until `need` bytes fit. */
async function makeRoom(sub: string, id: string, need: number, budget: number): Promise<void> {
  const rows = await sql<{ sub: string; upload_id: string; idle: string | number | null; n: string | number }>(
    `select p.sub, p.upload_id, extract(epoch from (now() - u.created_at)) * 1000 as idle, p.n
     from (select sub, upload_id, sum(n)::bigint as n from (
             select sub, upload_id, octet_length(bytes)::bigint as n from audio_stage_parts
             union all select sub, upload_id, pg_column_size(payload)::bigint from audio_stage_results
             union all select sub, upload_id, octet_length(pcm)::bigint from audio_stage_speakers
             union all select sub, upload_id, ${Math.floor(sessionOverhead())}::bigint from audio_stage_uploads
           ) held group by sub, upload_id) p
     left join audio_stage_uploads u on u.sub = p.sub and u.upload_id = p.upload_id
     order by u.created_at asc nulls first`,
  );
  const idle = state.idle ?? { own: OWN_IDLE_MS, other: OTHER_IDLE_MS };
  const me = (r: { sub: string; upload_id: string }) => r.sub === sub && r.upload_id === id;
  const others = rows.filter((r) => !me(r));
  const own = others.filter((r) => viewerOf(r.sub) === viewerOf(sub) && (r.idle == null || num(r.idle) >= idle.own));
  const rest = others.filter((r) => viewerOf(r.sub) !== viewerOf(sub) && (r.idle == null || num(r.idle) >= idle.other));
  const mine = rows.filter(me).reduce((n, r) => n + num(r.n), 0);
  if (mine + need > budget) throw fullError(budget, true);
  let used = state.used;
  const spare = [...own, ...rest];
  // Free nothing when even all of it would not be enough.
  if (used - spare.reduce((n, r) => n + num(r.n), 0) + need > budget) throw fullError(budget, false);
  const freed: typeof spare = [];
  for (const r of spare) {
    if (used + need <= budget) break;
    freed.push(r);
    used -= num(r.n);
  }
  await freeSessions(freed);
  if ((await stagingUsed(true)) + need > budget) throw fullError(budget, false);
}

/** Make sure `bytes` more would fit for session (sub, id), without counting them yet. */
export async function ensureStaging(sub: string, id: string, bytes: number): Promise<void> {
  const budget = await stagingBudget();
  if ((await stagingUsed()) + bytes > budget) {
    if ((await stagingUsed(true)) + bytes > budget) await makeRoom(sub, id, bytes, budget);
  }
}

/**
 * Claim `bytes` of the budget before writing them for session (sub, id).
 * Throws a final error when they cannot fit; the caller frees the session.
 */
export async function claimStaging(sub: string, id: string, bytes: number): Promise<void> {
  await ensureStaging(sub, id, bytes);
  state.used += bytes;
  state.since += bytes;
}

/** Whether `bytes` more would fit now, without claiming them. */
export async function stagingRoom(): Promise<number> {
  return Math.max(0, (await stagingBudget()) - (await stagingUsed(true)));
}

function bounded(work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work.then(() => undefined, (err) => console.warn("staging reclaim failed", err instanceof Error ? err.message : err)),
    new Promise<void>((r) => (timer = setTimeout(r, RECLAIM_MS))),
  ]).finally(() => clearTimeout(timer));
}

/** Deleted rows keep their space until the tables are emptied outright. */
async function emptyStaging(): Promise<void> {
  try {
    await sql(`truncate audio_stage_parts, audio_stage_results, audio_stage_speakers, audio_stage_uploads`);
  } catch {
    for (const t of ["audio_stage_parts", "audio_stage_results", "audio_stage_speakers", "audio_stage_uploads"]) await sql(`delete from ${t}`);
    await bounded(sql(`vacuum audio_stage_parts`));
  }
  stagingFreed();
}

/** After the database itself filled up: free this session and hand its space back. */
export async function freeOnDatabaseFull(sub: string, id: string): Promise<void> {
  try {
    await freeSession(sub, id);
    const cutoff = new Date(Date.now() - (state.idle?.own ?? OWN_IDLE_MS)).toISOString();
    const active = await sql(`select 1 from audio_stage_uploads where created_at >= $1::timestamptz limit 1`, [cutoff]);
    if (!active.length) await emptyStaging();
    else await bounded(sql(`vacuum audio_stage_parts`));
  } catch (err) {
    console.error("staging not freed", err instanceof Error ? err.message : err);
  }
}

/** Run a history write; when the database is full, give up all temporary audio for it. */
export async function withHistoryRoom<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (!isDatabaseFull(err)) throw err;
  }
  await emptyStaging().catch((err) => console.error("staging not freed", err instanceof Error ? err.message : err));
  try {
    return await write();
  } catch (err) {
    if (!isDatabaseFull(err)) throw err;
    throw new DiarizeError(
      "La base de données est pleine : cette diarisation n’a pas pu être enregistrée. Exportez-la, puis supprimez d’anciennes diarisations de l’historique.",
      507,
      false,
      "database_full",
    );
  }
}
