/** Soft limit per Whisper request (margin under 25 Mo). */
export const WHISPER_CHUNK_BYTES = 18 * 1024 * 1024;
/**
 * Max size for ONE HTTP POST to /api/transcribe.
 * Host gateways often 413 above ~4–10 Mo — keep parts smaller.
 */
export const REQUEST_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Client starts splitting at this size (WAV byte-split or Web Audio).
 */
export const CLIENT_CHUNK_BYTES = REQUEST_MAX_BYTES;
/** Hard limit for the original file before client split. */
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
/** Target seconds per segment — short enough for Whisper + gateway. */
export const SEGMENT_SECONDS = 90;
/** Split when duration exceeds this, even if the file is "small". */
export const LONG_AUDIO_SECONDS = 90;
