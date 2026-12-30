/**
 * Upload vs OpenAI budgets are SEPARATE.
 * Cursor apps gateway returns bare JSON 413 well below the old ~3 Mo guess
 * → every client POST must stay under GATEWAY_MAX_BYTES (proven hard cap).
 * Server→OpenAI WAV parts never cross the gateway.
 */

/** Hard max bytes for one HTTP POST to /api/diarize-audio (Cursor apps). */
export const GATEWAY_MAX_BYTES = 512 * 1024;
/** Client upload slice: large multipart margin under GATEWAY_MAX_BYTES. */
export const CLIENT_UPLOAD_BYTES = 192 * 1024;
/** After a gateway 413: even smaller slices. */
export const CHUNK_RETRY_BYTES = 96 * 1024;
/** Smallest slice the client will ever send. */
export const MIN_UPLOAD_BYTES = 64 * 1024;

/**
 * Capacity assumed for the hosted database, which also keeps the history.
 * The host publishes no figure; 1 GiB is the smallest allowance of the
 * managed Postgres its setup points to. A smaller limit reported by the
 * database itself takes precedence (stage-budget.ts).
 */
export const DATABASE_ASSUMED_BYTES = 1024 * 1024 * 1024;
/** Temporary audio held at once by all imports, cutting sessions and exports together. */
export const STAGING_BUDGET_BYTES = 512 * 1024 * 1024;
/**
 * Max bytes staged on the server for one import. A file of this size and the
 * audio prepared from it for MAX_AUDIO_SECONDS fit STAGING_BUDGET_BYTES together.
 */
export const STAGE_TOTAL_BYTES = 256 * 1024 * 1024;
/** Enough slices to carry STAGE_TOTAL_BYTES at MIN_UPLOAD_BYTES. */
export const STAGE_SLICE_LIMIT = STAGE_TOTAL_BYTES / MIN_UPLOAD_BYTES; // 4096
/**
 * Largest MP3 or AAC file accepted for one import. Above STAGE_TOTAL_BYTES such
 * a file is sent a stretch at a time and each stretch is erased once converted,
 * so the database never holds it whole. 8 h take 880 MiB at 256 kbit/s, the
 * bitrate Plaud announces, and 1.1 GiB at 320 kbit/s, the most MP3 allows.
 */
export const STREAM_MAX_BYTES = 1280 * 1024 * 1024;
/** Enough slices to carry STREAM_MAX_BYTES at MIN_UPLOAD_BYTES. */
export const STREAM_SLICE_LIMIT = STREAM_MAX_BYTES / MIN_UPLOAD_BYTES; // 20480
/** Bytes of such a file the browser sends ahead of the conversion. */
export const STREAM_AHEAD_BYTES = 32 * 1024 * 1024;
/** Most unconverted bytes of such a file the server holds. */
export const STREAM_HELD_BYTES = 96 * 1024 * 1024;
/**
 * Up to this size a file is copied whole: into memory in the browser and onto
 * the server's temporary disk. Larger files are read slice by slice.
 */
export const WHOLE_COPY_BYTES = 128 * 1024 * 1024;

/** "128 Mo", "2 Go" */
export function sizeCap(bytes: number): string {
  const gib = bytes / (1024 * 1024 * 1024);
  return gib >= 1 ? `${String(Math.round(gib * 100) / 100).replace(".", ",")} Go` : `${Math.round(bytes / (1024 * 1024))} Mo`;
}

/** Target PCM: mono, 16 kHz, 16-bit. */
export const PCM_RATE = 16_000;
export const PCM_BYTES_PER_SEC = PCM_RATE * 2;

/**
 * Longest audio per OpenAI call. Imports plan shorter calls that fit
 * OPENAI_CALL_TIMEOUT_MS (adaptive-parts.ts).
 */
export const SEGMENT_SECONDS = 45;
/** Overlap between consecutive parts (seconds). */
export const CHUNK_OVERLAP_SECONDS = 2;
/**
 * Longest recording accepted for one import. Its prepared audio takes about
 * 28 MiB per hour of STAGING_BUDGET_BYTES, and the open page drives the whole
 * import, about 10 min of work per hour of audio. An interrupted import
 * carries on where it stopped.
 */
export const MAX_AUDIO_SECONDS = 8 * 60 * 60;
/** Recordings up to this length keep the preparation and assembly tuned for sessions. */
export const SESSION_AUDIO_SECONDS = 2 * 60 * 60;
/** Encoders pad the end of a file; a recording of exactly the limit stays accepted. */
export const MAX_AUDIO_TOLERANCE_SECONDS = 5;
/** Seconds of audio one preparation step decodes. */
export const PREPARE_STEP_SECONDS = 5 * 60;
/** A preparation request chains further steps only while under this time. */
export const PREPARE_BUDGET_MS = 6_000;
/** Most steps one preparation request chains. */
export const PREPARE_MAX_STEPS = 8;
/** Upper bound on prepared parts for MAX_AUDIO_SECONDS. */
export const MAX_PREPARED_PARTS =
  Math.ceil(MAX_AUDIO_SECONDS / (SEGMENT_SECONDS - CHUNK_OVERLAP_SECONDS)) + 2;

/**
 * Parallel OpenAI part requests on every surface. The browser only waits for
 * them; beyond this the server's voice analysis falls behind the calls.
 */
export const DIARIZE_PARALLEL = 4;
/** Gap between the starts of two part requests. */
export const DIARIZE_STAGGER_MS = 300;
/** Parallel upload slices. */
export const UPLOAD_PARALLEL = 4;
/** Safari sends one slice at a time: a sign-in gate refusal on parallel uploads would end the import. */
export const UPLOAD_PARALLEL_WEBKIT = 1;
/**
 * Hard limit for the original picked file. PCM WAV is reduced to 16 kHz mono
 * slice by slice before upload, so the picked file may exceed the staged cap.
 * 4 GiB is the most a standard WAV header can describe.
 */
export const UPLOAD_MAX_BYTES = 4 * 1024 * 1024 * 1024;

/** Longest time the server spends on one import request, every step included. */
export const REQUEST_BUDGET_MS = 24_000;
/** Server budget for one OpenAI call. */
export const OPENAI_CALL_TIMEOUT_MS = REQUEST_BUDGET_MS;
