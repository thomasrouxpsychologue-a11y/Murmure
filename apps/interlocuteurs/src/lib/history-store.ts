/**
 * Server-only diarization history. Every query is scoped to the viewer's
 * identity. These tables are separate from the temporary audio_stage_* tables.
 */

import { sql } from "./db";
import { withHistoryRoom } from "./stage-budget";
import type { DiarizationResult, DiarizationSegment, DiarizationSpeaker } from "./diarization-types";
import { DiarizeError } from "./diarize-error";
import {
  HISTORY_MAX_BYTES,
  HISTORY_MAX_CHUNKS,
  HISTORY_PAGE_SIZE,
  HISTORY_READ_BYTES,
  HISTORY_WRITE_BYTES,
  isHistoryId,
  type HistoryEntry,
  type HistorySummary,
} from "./history-types";
import { parsePeople } from "./import-options";

const UPLOAD_TTL_MS = 20 * 60 * 1000;
const LISTED_SPEAKERS = 6;

function invalid(message = "Diarisation illisible."): DiarizeError {
  return new DiarizeError(message, 400);
}

function checkId(id: string): string {
  if (!isHistoryId(id)) throw invalid("Identifiant de diarisation invalide.");
  return id;
}

function checkSub(sub: string): string {
  if (!sub) throw new DiarizeError("Identité viewer invalide.", 403);
  return sub;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function text(v: unknown, max: number): string {
  if (typeof v !== "string" || v.length > max) throw invalid();
  return v;
}

function num(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw invalid();
  return v;
}

/** Postgres text refuses NUL characters. */
function column(v: string, max: number): string {
  return v.replace(/\u0000/g, "").slice(0, max);
}

function parseSpeaker(v: unknown): DiarizationSpeaker {
  if (!isRecord(v)) throw invalid();
  return { id: text(v.id, 200), label: text(v.label, 500) };
}

function parseSegment(v: unknown): DiarizationSegment {
  if (!isRecord(v)) throw invalid();
  const seg: DiarizationSegment = {
    id: text(v.id, 200),
    speakerId: text(v.speakerId, 200),
    start: num(v.start),
    end: num(v.end),
    text: text(v.text, 2_000_000),
  };
  if (v.confidence !== undefined) seg.confidence = num(v.confidence);
  if (typeof v.shortTurn === "boolean") seg.shortTurn = v.shortTurn;
  if (typeof v.overlap === "boolean") seg.overlap = v.overlap;
  return seg;
}

export function parseHistoryEntry(id: string, raw: unknown): HistoryEntry {
  if (!isRecord(raw) || !isRecord(raw.result)) throw invalid();
  const r = raw.result;
  if (!Array.isArray(r.speakers) || !Array.isArray(r.segments)) throw invalid();
  if (r.speakers.length > 20_000 || r.segments.length > 500_000) throw invalid();
  const createdAt = text(r.createdAt, 64);
  if (Number.isNaN(Date.parse(createdAt))) throw invalid();
  const result: DiarizationResult = {
    title: text(r.title, 1000),
    createdAt,
    method: text(r.method, 200),
    speakers: r.speakers.map(parseSpeaker),
    segments: r.segments.map(parseSegment),
    durationSec: num(r.durationSec),
    rawSegmentCount: num(r.rawSegmentCount),
  };
  if (Array.isArray(r.people)) {
    const people = parsePeople(r.people);
    if (people.length) result.people = people;
  }
  return {
    id,
    result,
    markdown: text(raw.markdown, HISTORY_MAX_BYTES),
    precision: raw.precision === true,
    uploadParts: typeof raw.uploadParts === "number" && Number.isInteger(raw.uploadParts) ? raw.uploadParts : 0,
  };
}

function iso(v: unknown): string {
  return new Date(v as string).toISOString();
}

type SummaryRow = {
  id: string;
  title: string;
  started_at: unknown;
  method: string;
  precision_engine: boolean;
  duration_sec: number;
  speakers_json: string;
  segment_count: number;
  updated_at: unknown;
};

const SUMMARY_COLUMNS = "id, title, started_at, method, precision_engine, duration_sec, speakers_json, segment_count, updated_at";

function summaryOf(row: SummaryRow): HistorySummary {
  const listed = JSON.parse(row.speakers_json) as { labels: string[]; count: number };
  return {
    id: row.id,
    title: row.title,
    startedAt: iso(row.started_at),
    method: row.method,
    precision: Boolean(row.precision_engine),
    durationSec: Number(row.duration_sec),
    speakers: listed.labels,
    speakerCount: listed.count,
    segmentCount: Number(row.segment_count),
    updatedAt: iso(row.updated_at),
  };
}

export async function listHistory(sub: string, offset = 0): Promise<{ entries: HistorySummary[]; more: boolean }> {
  const rows = await sql<SummaryRow>(
    `select ${SUMMARY_COLUMNS} from diarization_history
     where sub = $1 order by started_at desc, id desc limit $2 offset $3`,
    [checkSub(sub), HISTORY_PAGE_SIZE + 1, offset],
  );
  return { entries: rows.slice(0, HISTORY_PAGE_SIZE).map(summaryOf), more: rows.length > HISTORY_PAGE_SIZE };
}

export async function readHistoryChunk(
  sub: string,
  id: string,
  index: number,
): Promise<{ revision: number; index: number; total: number; data: string }> {
  const rows = await sql<{ revision: number; size: number; chunk: unknown }>(
    `select revision, octet_length(payload) as size,
            substring(convert_to(payload, 'UTF8') from $3::int for $4::int) as chunk
     from diarization_history where sub = $1 and id = $2`,
    [checkSub(sub), checkId(id), index * HISTORY_READ_BYTES + 1, HISTORY_READ_BYTES],
  );
  const row = rows[0];
  if (!row) throw new DiarizeError("Cette diarisation n’est plus dans l’historique.", 404, false, "not_found");
  const total = Math.max(1, Math.ceil(Number(row.size) / HISTORY_READ_BYTES));
  if (index >= total) throw invalid("Index de morceau hors limites.");
  return { revision: Number(row.revision), index, total, data: asBuffer(row.chunk).toString("base64") };
}

function asBuffer(value: unknown): Buffer {
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (typeof value === "string" && value.startsWith("\\x")) return Buffer.from(value.slice(2), "hex");
  throw new DiarizeError("Données d’historique illisibles.", 500);
}

function commit(sub: string, entry: HistoryEntry, transferId: string, create: boolean): Promise<HistorySummary> {
  return withHistoryRoom(() => commitOnce(sub, entry, transferId, create));
}

async function commitOnce(sub: string, entry: HistoryEntry, transferId: string, create: boolean): Promise<HistorySummary> {
  const { result } = entry;
  const values = [
    sub,
    entry.id,
    column(result.title.trim() || "Diarisation", 300),
    new Date(result.createdAt).toISOString(),
    column(result.method, 200),
    entry.precision,
    result.durationSec,
    JSON.stringify({
      labels: result.speakers.slice(0, LISTED_SPEAKERS).map((s) => s.label.slice(0, 60)),
      count: result.speakers.length,
    }),
    result.segments.length,
    JSON.stringify(entry),
    transferId,
  ];
  const rows = create
    ? await sql<SummaryRow>(
        `insert into diarization_history
           (sub, id, title, started_at, method, precision_engine, duration_sec, speakers_json, segment_count, payload, transfer_id)
         values ($1, $2, $3, $4::timestamptz, $5, $6, $7, $8, $9, $10, $11)
         on conflict (sub, id) do update set
           title = excluded.title, started_at = excluded.started_at, method = excluded.method,
           precision_engine = excluded.precision_engine, duration_sec = excluded.duration_sec,
           speakers_json = excluded.speakers_json, segment_count = excluded.segment_count,
           payload = excluded.payload, transfer_id = excluded.transfer_id,
           revision = diarization_history.revision + 1, updated_at = now()
         returning ${SUMMARY_COLUMNS}`,
        values,
      )
    : await sql<SummaryRow>(
        `update diarization_history set
           title = $3, started_at = $4::timestamptz, method = $5, precision_engine = $6, duration_sec = $7,
           speakers_json = $8, segment_count = $9, payload = $10, transfer_id = $11,
           revision = revision + 1, updated_at = now()
         where sub = $1 and id = $2
         returning ${SUMMARY_COLUMNS}`,
        values,
      );
  if (!rows[0]) throw new DiarizeError("Cette diarisation n’est plus dans l’historique.", 404, false, "not_found");
  return summaryOf(rows[0]);
}

function decode(id: string, bytes: Uint8Array): HistoryEntry {
  if (bytes.length > HISTORY_MAX_BYTES) throw new DiarizeError("Diarisation trop volumineuse pour l’historique.", 422);
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalid();
  }
  return parseHistoryEntry(id, raw);
}

/**
 * Store one slice of an entry. The last slice commits the whole entry at once,
 * so a reader never sees a half-written result. Retries are idempotent.
 */
export async function writeHistoryChunk(opts: {
  sub: string;
  id: string;
  transferId: string;
  index: number;
  total: number;
  bytes: Uint8Array;
  create: boolean;
}): Promise<HistorySummary | null> {
  const sub = checkSub(opts.sub);
  const id = checkId(opts.id);
  const transferId = checkId(opts.transferId);
  const { index, total, bytes } = opts;
  if (!Number.isInteger(total) || total < 1 || total > HISTORY_MAX_CHUNKS || !Number.isInteger(index) || index < 0 || index >= total) {
    throw invalid("Index de morceau d’historique invalide.");
  }
  if (!bytes.length) throw invalid("Morceau d’historique vide.");
  if (bytes.length > HISTORY_WRITE_BYTES) throw new DiarizeError("Morceau d’historique trop volumineux.", 413);

  if (total === 1) return commit(sub, decode(id, bytes), transferId, opts.create);

  const done = await sql<SummaryRow>(
    `select ${SUMMARY_COLUMNS} from diarization_history where sub = $1 and id = $2 and transfer_id = $3`,
    [sub, id, transferId],
  );
  if (done[0]) return summaryOf(done[0]);

  if (index === 0) {
    await sql(`delete from diarization_history_uploads where created_at < $1::timestamptz`, [
      new Date(Date.now() - UPLOAD_TTL_MS).toISOString(),
    ]);
  }
  await withHistoryRoom(() =>
    sql(
      `insert into diarization_history_uploads (sub, transfer_id, chunk_index, bytes) values ($1, $2, $3, $4)
       on conflict (sub, transfer_id, chunk_index) do update set bytes = excluded.bytes`,
      [sub, transferId, index, asBuffer(bytes)],
    ),
  );
  if (index < total - 1) return null;

  const rows = await sql<{ chunk_index: number; bytes: unknown }>(
    `select chunk_index, bytes from diarization_history_uploads
     where sub = $1 and transfer_id = $2 order by chunk_index asc`,
    [sub, transferId],
  );
  if (rows.length !== total || rows.some((r, i) => Number(r.chunk_index) !== i)) {
    throw new DiarizeError("Envoi de l’historique incomplet.", 409, false, "incomplete");
  }
  const drop = () => sql(`delete from diarization_history_uploads where sub = $1 and transfer_id = $2`, [sub, transferId]);
  try {
    const summary = await commit(sub, decode(id, Buffer.concat(rows.map((r) => asBuffer(r.bytes)))), transferId, opts.create);
    await drop();
    return summary;
  } catch (err) {
    if (err instanceof DiarizeError && !err.retryable) await drop();
    throw err;
  }
}

export async function deleteHistory(sub: string, id: string): Promise<void> {
  await sql(`delete from diarization_history where sub = $1 and id = $2`, [checkSub(sub), checkId(id)]);
}

export async function hasHistory(sub: string, id: string): Promise<boolean> {
  return (await sql(`select 1 from diarization_history where sub = $1 and id = $2`, [checkSub(sub), checkId(id)])).length > 0;
}
