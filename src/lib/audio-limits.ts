/**
 * Split whenever the original file exceeds one part.
 * Smaller pieces pass Whisper / gateway more reliably (évite 413).
 */
export const CHUNK_PART_BYTES = 2 * 1024 * 1024;
/** Same as part size — always split above one piece. */
export const SPLIT_THRESHOLD_BYTES = CHUNK_PART_BYTES;
/** Whisper absolute max for a single API call. */
export const WHISPER_MAX_BYTES = 25 * 1024 * 1024;
/** Smaller retry pieces if a part still fails (413 / trop lourd). */
export const CHUNK_RETRY_BYTES = 1 * 1024 * 1024;
/** @deprecated aliases */
export const WHISPER_CHUNK_BYTES = CHUNK_PART_BYTES;
export const CLIENT_CHUNK_BYTES = CHUNK_PART_BYTES;
/** Max accepted on one POST. */
export const REQUEST_MAX_BYTES = WHISPER_MAX_BYTES;
/** Hard limit for the original file (will be split into many parts). */
export const UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/**
 * FFmpeg segment length for compressed audio.
 * ~2 Mo @ ~64 kbps mono ≈ 250 s — use 90 s for VBR headroom / gateway.
 */
export const SEGMENT_SECONDS = 90;
/** @deprecated — never split by duration alone (causait 1,5 Mo → 15 parts). */
export const LONG_AUDIO_SECONDS = Number.POSITIVE_INFINITY;
