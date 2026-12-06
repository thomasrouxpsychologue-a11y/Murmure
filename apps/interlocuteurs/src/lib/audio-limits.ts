/**
 * Gateway-safe WAV chunks after PCM normalize.
 * Prefer fewer larger parts (better diarize) under the ~3 Mo POST cap.
 */
/** Target WAV part (~2.5 Mo @ 16 kHz mono ≈ ~75–80 s). */
export const CHUNK_PART_BYTES = Math.floor(2.5 * 1024 * 1024);
/** Split as soon as the original exceeds one safe part. */
export const SPLIT_THRESHOLD_BYTES = CHUNK_PART_BYTES;
/** Whisper absolute max for a single OpenAI API call. */
export const WHISPER_MAX_BYTES = 25 * 1024 * 1024;
/**
 * Max body for one HTTP POST to the published app gateway (Cursor / edge).
 * Typical limit ~4.5 Mo — leave headroom for multipart framing.
 */
export const GATEWAY_MAX_BYTES = 3 * 1024 * 1024;
/** Retry after 413: smaller pieces. */
export const CHUNK_RETRY_BYTES = 768 * 1024;
/** Parallel diarize requests (wall-clock vs rate limits). */
export const DIARIZE_PARALLEL = 4;
/** @deprecated aliases */
export const WHISPER_CHUNK_BYTES = CHUNK_PART_BYTES;
export const CLIENT_CHUNK_BYTES = CHUNK_PART_BYTES;
/** Max accepted on one POST to /api/diarize-audio (gateway-safe). */
export const REQUEST_MAX_BYTES = GATEWAY_MAX_BYTES;
/** Hard limit for the original file (will be split into many parts). */
export const UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * Wall-clock cap per WAV part after 16 kHz mono remux.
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
