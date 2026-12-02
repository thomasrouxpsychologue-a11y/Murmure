/**
 * Whisper hard cap is 25 Mo. Do NOT split files under this size
 * (Thomas: « Ne pas découper les fichiers de moins de 25 Mo »).
 */
export const WHISPER_MAX_BYTES = 25 * 1024 * 1024;
/** Alias — single POST / client split threshold. */
export const WHISPER_CHUNK_BYTES = WHISPER_MAX_BYTES;
export const REQUEST_MAX_BYTES = WHISPER_MAX_BYTES;
export const CLIENT_CHUNK_BYTES = WHISPER_MAX_BYTES;
/** Hard limit for the original file before client split. */
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
/**
 * Target seconds per segment ONLY when splitting files above 25 Mo.
 */
export const SEGMENT_SECONDS = 10 * 60;
/** @deprecated duration no longer forces a split under 25 Mo. */
export const LONG_AUDIO_SECONDS = Number.POSITIVE_INFINITY;
