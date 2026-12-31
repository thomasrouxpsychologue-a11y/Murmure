/**
 * Download one Plaud recording on the server and stage it like a manual import.
 * The browser never receives the audio bytes.
 */

import { CLIENT_UPLOAD_BYTES, STAGE_TOTAL_BYTES, STREAM_AHEAD_BYTES, STREAM_MAX_BYTES } from "./audio-limits";
import { sql } from "./db";
import { DiarizeError } from "./diarize-error";
import { allowedDownloadHost } from "./plaud-parse";
import { plaudRecordingDownload } from "./plaud-mcp";
import { stageAudioChunk } from "./server-mp3-pipeline";

const SLICE = CLIENT_UPLOAD_BYTES;
const STEP_MS = 18_000;
const STEP_BYTES = 8 * 1024 * 1024;

export type PlaudPullState = {
  uploadId: string;
  name: string;
  mime: string;
  size: number;
  sliceBytes: number;
  chunkTotal: number;
  streamed: boolean;
  stagedUntil: number;
  done: boolean;
};

type PullRow = {
  upload_id: string;
  file_id: string;
  filename: string;
  mime: string;
  size_bytes: string | number;
  slice_bytes: number;
  chunk_total: number;
  streamed: boolean;
  download_url: string;
  staged_until: number;
};

function newUploadId(): string {
  return `audio_${crypto.randomUUID().replace(/-/g, "")}`;
}

function sniff(bytes: Uint8Array): { ext: string; mime: string } {
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    return { ext: "wav", mime: "audio/wav" };
  }
  if (bytes.length >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return { ext: "mp3", mime: "audio/mpeg" };
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) {
    return (bytes[1]! & 0x16) === 0x10 ? { ext: "aac", mime: "audio/aac" } : { ext: "mp3", mime: "audio/mpeg" };
  }
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return { ext: "m4a", mime: "audio/mp4" };
  }
  return { ext: "bin", mime: "application/octet-stream" };
}

function fileName(name: string, ext: string): string {
  const base = name.replace(/[\\/:*?"<>|]+/g, " ").trim() || "Enregistrement Plaud";
  return /\.[A-Za-z0-9]{2,5}$/.test(base) ? base.slice(0, 180) : `${base.slice(0, 170)}.${ext}`;
}

async function readPull(sub: string, uploadId: string): Promise<PullRow> {
  const rows = await sql<PullRow>(
    `select upload_id, file_id, filename, mime, size_bytes, slice_bytes, chunk_total, streamed, download_url, staged_until
     from plaud_pulls where sub = $1 and upload_id = $2`,
    [sub, uploadId],
  );
  if (!rows[0]) throw new DiarizeError("Ce téléchargement Plaud a expiré. Relancez-le.", 410);
  return rows[0];
}

function stateOf(row: PullRow): PlaudPullState {
  const size = Number(row.size_bytes);
  const done = row.streamed ? row.staged_until >= Math.min(row.chunk_total, Math.ceil(STREAM_AHEAD_BYTES / row.slice_bytes)) : row.staged_until >= row.chunk_total;
  return {
    uploadId: row.upload_id,
    name: row.filename,
    mime: row.mime,
    size,
    sliceBytes: row.slice_bytes,
    chunkTotal: row.chunk_total,
    streamed: row.streamed,
    stagedUntil: row.staged_until,
    done,
  };
}

async function fetchRange(url: string, start: number, end: number): Promise<Uint8Array> {
  if (!allowedDownloadHost(url)) throw new DiarizeError("Lien audio Plaud refusé.", 502);
  const res = await fetch(url, { headers: { range: `bytes=${start}-${end}` }, redirect: "follow" });
  if (res.status === 403 || res.status === 401) throw new DiarizeError("Le lien audio Plaud a expiré. Relancez le téléchargement.", 410, true);
  if (!res.ok && res.status !== 206) throw new DiarizeError("Téléchargement Plaud impossible.", 502, true);
  const finalUrl = res.url || url;
  if (!allowedDownloadHost(finalUrl)) throw new DiarizeError("Lien audio Plaud refusé.", 502);
  return new Uint8Array(await res.arrayBuffer());
}

async function measure(url: string): Promise<{ size: number; head: Uint8Array }> {
  if (!allowedDownloadHost(url)) throw new DiarizeError("Lien audio Plaud refusé.", 502);
  const headRes = await fetch(url, { method: "HEAD", redirect: "follow" });
  const headUrl = headRes.url || url;
  if (headRes.ok && allowedDownloadHost(headUrl)) {
    const size = Number(headRes.headers.get("content-length") || 0);
    if (size > 0) {
      const head = await fetchRange(headUrl, 0, Math.min(31, size - 1));
      return { size, head };
    }
  }
  const ranged = await fetch(url, { headers: { range: "bytes=0-31" }, redirect: "follow" });
  if (!ranged.ok && ranged.status !== 206) throw new DiarizeError("Téléchargement Plaud impossible.", 502, true);
  const finalUrl = ranged.url || url;
  if (!allowedDownloadHost(finalUrl)) throw new DiarizeError("Lien audio Plaud refusé.", 502);
  const head = new Uint8Array(await ranged.arrayBuffer());
  const total = ranged.headers.get("content-range")?.match(/\/(\d+)\s*$/)?.[1];
  const size = total ? Number(total) : Number(ranged.headers.get("content-length") || 0);
  if (!(size > 0)) throw new DiarizeError("Plaud n’a pas indiqué la taille de l’enregistrement.", 502, true);
  return { size, head };
}

async function stageUntil(sub: string, row: PullRow, until: number, budgetMs: number): Promise<PullRow> {
  const size = Number(row.size_bytes);
  const started = Date.now();
  let staged = row.staged_until;
  const stream = row.streamed ? { size, slice: row.slice_bytes } : undefined;
  while (staged < until && staged < row.chunk_total) {
    if (Date.now() - started > budgetMs && staged > row.staged_until) break;
    const start = staged * row.slice_bytes;
    const end = Math.min(size, start + row.slice_bytes) - 1;
    const bytes = await fetchRange(row.download_url, start, end);
    const expect = end - start + 1;
    if (bytes.length !== expect) throw new DiarizeError("Téléchargement Plaud incomplet. Réessayez.", 502, true);
    await stageAudioChunk({
      sub,
      uploadId: row.upload_id,
      chunkIndex: staged,
      chunkTotal: row.chunk_total,
      bytes,
      filename: row.filename,
      mime: row.mime,
      stream,
    });
    staged += 1;
    if (staged > row.staged_until && (staged - row.staged_until) * row.slice_bytes >= STEP_BYTES && Date.now() - started > 4_000) break;
  }
  if (staged !== row.staged_until) {
    await sql("update plaud_pulls set staged_until = $3 where sub = $1 and upload_id = $2", [sub, row.upload_id, staged]);
  }
  return { ...row, staged_until: staged };
}

export async function startPlaudPull(sub: string, fileId: string): Promise<PlaudPullState> {
  const download = await plaudRecordingDownload(sub, fileId);
  const { size, head } = await measure(download.url);
  const kind = sniff(head);
  const streamed = size > STAGE_TOTAL_BYTES && (kind.ext === "mp3" || kind.ext === "aac");
  if (size > (streamed ? STREAM_MAX_BYTES : STAGE_TOTAL_BYTES)) {
    throw new DiarizeError(
      size > STAGE_TOTAL_BYTES
        ? "Cet enregistrement dépasse 256 Mo. Exportez-le en MP3 depuis Plaud, ou découpez-le."
        : "Fichier trop volumineux.",
      422,
    );
  }
  const chunkTotal = Math.ceil(size / SLICE);
  const uploadId = newUploadId();
  const filename = fileName(download.name, kind.ext);
  const mime = download.mime || kind.mime;
  await sql(
    `insert into plaud_pulls (sub, upload_id, file_id, filename, mime, size_bytes, slice_bytes, chunk_total, streamed, download_url, staged_until)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0)`,
    [sub, uploadId, fileId, filename, mime, size, SLICE, chunkTotal, streamed, download.url],
  );
  const row = await readPull(sub, uploadId);
  const target = streamed ? Math.min(chunkTotal, Math.ceil(STREAM_AHEAD_BYTES / SLICE)) : chunkTotal;
  return stateOf(await stageUntil(sub, row, target, STEP_MS));
}

export async function continuePlaudPull(sub: string, uploadId: string): Promise<PlaudPullState> {
  const row = await readPull(sub, uploadId);
  const target = row.streamed ? Math.min(row.chunk_total, Math.ceil(STREAM_AHEAD_BYTES / row.slice_bytes)) : row.chunk_total;
  return stateOf(await stageUntil(sub, row, target, STEP_MS));
}

/** Stage the next slices a streamed preparation asked for. */
export async function feedPlaudPull(sub: string, uploadId: string, from: number, count: number): Promise<PlaudPullState> {
  const row = await readPull(sub, uploadId);
  if (!Number.isInteger(from) || from < 0 || from >= row.chunk_total) throw new DiarizeError("Morceau Plaud invalide.", 400);
  const until = Math.min(row.chunk_total, from + Math.max(1, Math.min(count, 200)));
  const staged = await stageUntil(sub, { ...row, staged_until: Math.min(row.staged_until, from) }, until, STEP_MS);
  // staged_until only moves forward.
  const ahead = Math.max(row.staged_until, staged.staged_until);
  if (ahead !== staged.staged_until) {
    await sql("update plaud_pulls set staged_until = $3 where sub = $1 and upload_id = $2", [sub, uploadId, ahead]);
  }
  return stateOf({ ...staged, staged_until: ahead });
}
