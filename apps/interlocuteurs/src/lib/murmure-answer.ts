/** What /murmure sends back to Murmure. */

import type { DiarizationResult } from "./diarization-types";
import { HistoryError, listMarkdownFiles, loadHistoryEntry, loadMarkdownFile } from "./history-client";
import type { MarkdownSummary } from "./history-types";
import {
  BRIDGE_MAX_CHARS,
  BRIDGE_MAX_TEXT,
  sealAnswer,
  type BridgeAnswer,
  type BridgeContent,
  type BridgeError,
  type BridgeRequest,
} from "./murmure-bridge";
import { MURMURE_LIVE_URL } from "./murmure-link";

/** Recent files travel with the list, so picking one needs no second trip. */
const PRELOAD_FILES = 6;
const PRELOAD_BYTES = 300 * 1024;
const PRELOAD_WAIT_MS = 6_000;
/** Markdown marks make a file a little longer than its transcript; Murmure checks the exact length. */
const MAX_FILE_CHARS = Math.round(BRIDGE_MAX_TEXT * 1.25);
/** French text takes at most about two bytes a character. */
const MAX_FILE_BYTES = MAX_FILE_CHARS * 2;
/** Beyond this, timed turns would not fit beside the text, so they are not even read. */
const MAX_SEGMENT_CHARS = 700_000;

const isLocal = (host: string) => host === "localhost" || host === "127.0.0.1";

/** The only place an answer goes: the published Murmure, or a local one during development. */
export function bridgeReturnOrigin(here: { hostname: string }, search: string): string {
  if (!isLocal(here.hostname)) return MURMURE_LIVE_URL;
  const port = new URLSearchParams(search).get("p") ?? "";
  return `http://${here.hostname}:${/^\d{2,5}$/.test(port) ? port : "3000"}`;
}

export function packSegments(result: DiarizationResult): NonNullable<BridgeContent["segments"]> {
  const speakers = result.speakers.map((s) => s.label);
  const index = new Map(result.speakers.map((s, i) => [s.id, i]));
  const list = result.segments.map((seg): [number, number, number, string, number] => {
    let i = index.get(seg.speakerId);
    if (i === undefined) {
      i = speakers.push("Locuteur") - 1;
      index.set(seg.speakerId, i);
    }
    return [i, Math.round(seg.start * 1000), Math.round(seg.end * 1000), seg.text, (seg.overlap ? 1 : 0) | (seg.shortTurn ? 2 : 0)];
  });
  return { method: result.method, speakers, list };
}

/** Timed turns are a bonus: without them the file still arrives. */
async function segmentsOf(id: string): Promise<BridgeContent["segments"]> {
  try {
    return packSegments((await loadHistoryEntry(id)).result);
  } catch {
    return undefined;
  }
}

async function loadContent(id: string, check: string): Promise<BridgeContent> {
  const [{ file, content }, segments] = await Promise.all([loadMarkdownFile(id, check), segmentsOf(id)]);
  return { file, content, segments };
}

function preloadable(files: MarkdownSummary[]): MarkdownSummary[] {
  const out: MarkdownSummary[] = [];
  let bytes = 0;
  for (const f of files) {
    if (out.length >= PRELOAD_FILES) break;
    if (bytes + f.size > PRELOAD_BYTES) continue;
    bytes += f.size;
    out.push(f);
  }
  return out;
}

function errorOf(err: unknown): BridgeError {
  if (err instanceof HistoryError) {
    if (err.code === "other_viewer") return "other_viewer";
    if (err.code === "not_found") return "not_found";
  }
  return "unavailable";
}

const withoutSegments = ({ file, content }: BridgeContent): BridgeContent => ({ file, content });

/** Seal the fullest answer that fits. */
export async function sealFitting(answer: BridgeAnswer, key: string, max = BRIDGE_MAX_CHARS): Promise<string> {
  const tries: BridgeContent[][] = [answer.contents];
  if (answer.contents.length) {
    tries.push(answer.contents.map(withoutSegments));
    if (answer.list) {
      if (answer.contents.length > 1) tries.push([withoutSegments(answer.contents[0]!)]);
      tries.push([]);
    }
  }
  for (const contents of tries) {
    const sealed = await sealAnswer({ ...answer, contents }, key);
    if (sealed.length <= max) return sealed;
  }
  return sealAnswer({ nonce: answer.nonce, viewer: answer.viewer, error: "too_large", contents: [] }, key);
}

/** Read what Murmure asked for. Failures worth retrying are thrown to the caller. */
export async function answerMurmure(req: BridgeRequest): Promise<string> {
  const check = `&n=${req.nonce}&v=${req.viewer}`;
  const base = { nonce: req.nonce, viewer: req.viewer };
  let answer: BridgeAnswer;
  try {
    if (req.fileId) {
      const { file, content } = await loadMarkdownFile(req.fileId, check, MAX_FILE_BYTES);
      if (file.size > MAX_FILE_BYTES || content.length > MAX_FILE_CHARS) answer = { ...base, error: "too_large", contents: [] };
      else answer = { ...base, contents: [{ file, content, segments: content.length > MAX_SEGMENT_CHARS ? undefined : await segmentsOf(req.fileId) }] };
    } else {
      const page = await listMarkdownFiles(req.offset, check);
      const wanted = preloadable(page.files);
      const loaded: (BridgeContent | undefined)[] = [];
      let next = 0;
      let over = false;
      const lane = async () => {
        while (!over && next < wanted.length) {
          const i = next++;
          loaded[i] = await loadContent(wanted[i]!.id, check).catch(() => undefined);
        }
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all([lane(), lane()]), new Promise((r) => (timer = setTimeout(r, PRELOAD_WAIT_MS)))]);
      over = true;
      clearTimeout(timer);
      answer = {
        ...base,
        viewer: page.viewer ?? "",
        list: { files: page.files, more: page.more, offset: req.offset },
        contents: wanted.map((_, i) => loaded[i]).filter((c): c is BridgeContent => Boolean(c)),
      };
    }
  } catch (err) {
    const error = errorOf(err);
    if (error === "unavailable") throw err;
    answer = { ...base, error, contents: [] };
  }
  return sealFitting(answer, req.key);
}
