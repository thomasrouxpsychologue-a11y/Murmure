/** Read the event stream of a diarization call, keeping what arrived if it stops early. */

export type StreamSegment = { speaker?: string; text?: string; start?: number; end?: number };

export type StreamResult = {
  segments: StreamSegment[];
  text: string;
  /** The call delivered its whole answer. */
  complete: boolean;
  /** When the last segment arrived. */
  lastAt: number;
  /** Error the stream reported, as a JSON body. */
  error?: string;
};

/** OpenAI delivers segments in bursts; wait this long for the rest of a burst. */
const BURST_MS = 250;

export function coveredBy(segments: StreamSegment[]): number {
  return segments.reduce((m, s) => (typeof s.end === "number" && Number.isFinite(s.end) ? Math.max(m, s.end) : m), 0);
}

/**
 * Collect segments until the stream ends, `signal` aborts, or `enough`
 * decides after a burst that waiting longer is pointless.
 */
export async function readDiarizeStream(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  enough: (coveredSec: number, at: number, segments: StreamSegment[]) => boolean,
): Promise<StreamResult> {
  const out: StreamResult = { segments: [], text: "", complete: false, lastAt: 0 };
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let burst: NodeJS.Timeout | undefined;
  let stop = () => {};
  const stopped = new Promise<null>((resolve) => {
    stop = () => resolve(null);
  });
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true });

  const line = (raw: string) => {
    if (!raw.startsWith("data:")) return;
    const data = raw.slice(5).trim();
    if (!data) return;
    if (data === "[DONE]") {
      out.complete = true;
      return;
    }
    let ev: StreamSegment & { type?: string; error?: unknown };
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    if (ev.type === "transcript.text.segment") {
      out.segments.push(ev);
      out.lastAt = Date.now();
      clearTimeout(burst);
      burst = setTimeout(() => {
        if (enough(coveredBy(out.segments), out.lastAt, out.segments)) stop();
      }, BURST_MS);
    } else if (ev.type === "transcript.text.done") {
      out.text = ev.text ?? "";
      out.complete = true;
    } else if (ev.type === "error" || ev.error) {
      out.error = data;
    }
  };

  try {
    while (!out.complete && !out.error) {
      const chunk = await Promise.race([reader.read(), stopped]);
      if (!chunk) break;
      if (chunk.done) {
        line(buffer + decoder.decode());
        break;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const l of lines) line(l);
    }
  } catch {
    /* aborted or cut: keep what arrived */
  } finally {
    clearTimeout(burst);
    signal.removeEventListener("abort", stop);
    reader.cancel().catch(() => undefined);
  }
  return out;
}
