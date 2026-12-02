/**
 * Do NOT split original files under this size (speed).
 * Aligns with Whisper’s hard cap — under 25 Mo = one shot.
 */
export const SPLIT_THRESHOLD_BYTES = 25 * 1024 * 1024;
/** Whisper absolute max for a single API call. */
export const WHISPER_MAX_BYTES = SPLIT_THRESHOLD_BYTES;
/**
 * Size of each piece WHEN we split (fichier > 25 Mo).
 * 25 Mo était trop gros pour les morceaux.
 */
export const CHUNK_PART_BYTES = 8 * 1024 * 1024;
/** Smaller retry pieces only for oversized files that still fail. */
export const CHUNK_RETRY_BYTES = 4 * 1024 * 1024;
/** @deprecated aliases */
export const WHISPER_CHUNK_BYTES = CHUNK_PART_BYTES;
export const CLIENT_CHUNK_BYTES = CHUNK_PART_BYTES;
/** Max accepted on one POST. */
export const REQUEST_MAX_BYTES = WHISPER_MAX_BYTES;
/** Hard limit for the original file (will be split into many parts). */
export const UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
/** Target seconds per segment when splitting oversized files. */
export const SEGMENT_SECONDS = 4 * 60;
/** @deprecated — never split by duration alone (causait 1,5 Mo → 15 parts). */
export const LONG_AUDIO_SECONDS = Number.POSITIVE_INFINITY;
