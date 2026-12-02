/**
 * Target size of each transcribed piece (~8 Mo).
 * Whisper max is 25 Mo — pieces stay well under for reliability.
 */
export const CHUNK_PART_BYTES = 8 * 1024 * 1024;
/**
 * Split any original file above this size so transcription always works,
 * whatever the durée / poids (Thomas: « peu importe la taille »).
 * Same as the piece budget: files ≤ 8 Mo stay whole.
 */
export const SPLIT_THRESHOLD_BYTES = CHUNK_PART_BYTES;
/** Whisper absolute max for a single API call. */
export const WHISPER_MAX_BYTES = 25 * 1024 * 1024;
/** Smaller retry pieces if an 8 Mo part still fails (413/502). */
export const CHUNK_RETRY_BYTES = 4 * 1024 * 1024;
/** @deprecated aliases */
export const WHISPER_CHUNK_BYTES = CHUNK_PART_BYTES;
export const CLIENT_CHUNK_BYTES = CHUNK_PART_BYTES;
/** Max accepted on one POST (never above Whisper). */
export const REQUEST_MAX_BYTES = WHISPER_MAX_BYTES;
/** Hard limit for the original file (client will split into many parts). */
export const UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** Target seconds per ffmpeg / Web Audio segment. */
export const SEGMENT_SECONDS = 4 * 60;
/** @deprecated */
export const LONG_AUDIO_SECONDS = Number.POSITIVE_INFINITY;
