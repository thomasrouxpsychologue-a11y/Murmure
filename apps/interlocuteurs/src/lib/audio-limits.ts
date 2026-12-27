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

/** Max bytes staged on the server for one import (2 h of 128 kbit/s MP3 is about 110 MiB). */
export const STAGE_TOTAL_BYTES = 128 * 1024 * 1024;
/** Enough slices to carry STAGE_TOTAL_BYTES at MIN_UPLOAD_BYTES. */
export const STAGE_SLICE_LIMIT = STAGE_TOTAL_BYTES / MIN_UPLOAD_BYTES; // 2048

/** Target PCM: mono, 16 kHz, 16-bit. */
export const PCM_RATE = 16_000;
export const PCM_BYTES_PER_SEC = PCM_RATE * 2;

/**
 * Seconds of audio per OpenAI call. gpt-4o-transcribe-diarize runs at roughly
 * 0.3× real time, so 30 s keeps one request near 10 s, under host timeouts.
 */
export const SEGMENT_SECONDS = 30;
/** Server→OpenAI PCM WAV part size (never crosses the apps gateway). */
export const OPENAI_WAV_PART_BYTES = SEGMENT_SECONDS * PCM_BYTES_PER_SEC + 44;
/** Overlap between consecutive parts (seconds). */
export const CHUNK_OVERLAP_SECONDS = 2;
/** Longest recording accepted for one import. */
export const MAX_AUDIO_SECONDS = 2 * 60 * 60;
/** Encoders pad the end of a file; a recording of exactly 2 h stays accepted. */
export const MAX_AUDIO_TOLERANCE_SECONDS = 5;
/** WAV longer than this is uploaded as 4-bit ADPCM (8 KB/s) instead of PCM (32 KB/s). */
export const COMPACT_WAV_AFTER_SECONDS = 10 * 60;
/** Seconds of audio one preparation request decodes at most. */
export const PREPARE_STEP_SECONDS = 10 * 60;
/** Upper bound on prepared parts for MAX_AUDIO_SECONDS. */
export const MAX_PREPARED_PARTS =
  Math.ceil(MAX_AUDIO_SECONDS / (SEGMENT_SECONDS - CHUNK_OVERLAP_SECONDS)) + 2;

/** Parallel OpenAI part requests on desktop. */
export const DIARIZE_PARALLEL = 3;
/**
 * Hard limit for the original picked file. PCM WAV is reduced to 16 kHz mono
 * slice by slice before upload, so the picked file may exceed the staged cap.
 */
export const UPLOAD_MAX_BYTES = 1024 * 1024 * 1024;

/** Server budget for one OpenAI call. */
export const OPENAI_CALL_TIMEOUT_MS = 24_000;
