/**
 * Upload vs OpenAI budgets are SEPARATE.
 * Cursor apps gateway returns bare JSON 413 well below the old ~3 Mo guess
 * → every client POST must stay under GATEWAY_MAX_BYTES (proven hard cap).
 * Server→OpenAI WAV parts can stay larger (Whisper allows 25 Mo).
 *
 * Multipart FormData framing eats headroom — keep CLIENT_UPLOAD well under
 * GATEWAY (192 KiB target — large multipart margin).
 */

/** Hard max bytes for one HTTP POST to /api/diarize-audio (Cursor apps). */
export const GATEWAY_MAX_BYTES = 512 * 1024;
/**
 * Target client upload slice (PCM WAV after WebAudio, or rare whole-file).
 * Aggressive under GATEWAY (512 KiB): ~192 KiB leaves large multipart margin.
 * Prefer always-works (zero 413) over fewer / faster POSTs.
 */
export const CLIENT_UPLOAD_BYTES = 192 * 1024;
/** Split as soon as the original exceeds one safe client upload. */
export const SPLIT_THRESHOLD_BYTES = CLIENT_UPLOAD_BYTES;
/** After a gateway 413: even smaller slices. */
export const CHUNK_RETRY_BYTES = 96 * 1024;
/**
 * Server→OpenAI PCM WAV parts after ffmpeg (never crosses the apps gateway).
 * ~2.5 Mo @ 16 kHz mono ≈ ~75–80 s.
 */
export const OPENAI_WAV_PART_BYTES = Math.floor(2.5 * 1024 * 1024);
/** @deprecated alias — client upload target (not OpenAI). */
export const CHUNK_PART_BYTES = CLIENT_UPLOAD_BYTES;
/** Whisper absolute max for a single OpenAI API call. */
export const WHISPER_MAX_BYTES = 25 * 1024 * 1024;
/** Parallel diarize requests (wall-clock vs rate limits). */
export const DIARIZE_PARALLEL = 4;
/** @deprecated aliases */
export const WHISPER_CHUNK_BYTES = OPENAI_WAV_PART_BYTES;
export const CLIENT_CHUNK_BYTES = CLIENT_UPLOAD_BYTES;
/** Max accepted on one POST to /api/diarize-audio (gateway-safe). */
export const REQUEST_MAX_BYTES = GATEWAY_MAX_BYTES;
/** Hard limit for the original file (will be split into many parts). */
export const UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * Wall-clock cap per OpenAI WAV part after 16 kHz mono remux.
 * Longer parts → fewer boundaries → better ASR / speaker continuity.
 */
export const SEGMENT_SECONDS = 80;
/**
 * Overlap between consecutive WAV parts (seconds).
 * Stitch drops the first half of the overlap on later parts.
 */
export const CHUNK_OVERLAP_SECONDS = 2;
/** @deprecated — never split by duration alone. */
export const LONG_AUDIO_SECONDS = Number.POSITIVE_INFINITY;
