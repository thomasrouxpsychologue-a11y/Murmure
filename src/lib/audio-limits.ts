/**
 * Do NOT split original files under this size
 * (Thomas: « Ne pas découper les fichiers de moins de 25 Mo »).
 */
export const SPLIT_THRESHOLD_BYTES = 25 * 1024 * 1024;
/** Whisper absolute max — also max for a single unsplit upload. */
export const WHISPER_MAX_BYTES = SPLIT_THRESHOLD_BYTES;
/**
 * Size of each piece WHEN we do split (>25 Mo or retry after erreur).
 * 25 Mo était trop gros pour les morceaux.
 */
export const CHUNK_PART_BYTES = 8 * 1024 * 1024;
/** @deprecated aliases kept for older imports */
export const WHISPER_CHUNK_BYTES = CHUNK_PART_BYTES;
export const CLIENT_CHUNK_BYTES = CHUNK_PART_BYTES;
/** Max accepted on one POST (unsplit file up to Whisper cap). */
export const REQUEST_MAX_BYTES = WHISPER_MAX_BYTES;
/** Hard limit for the original file before client split. */
export const UPLOAD_MAX_BYTES = 200 * 1024 * 1024;
/** Target seconds per ffmpeg segment when splitting oversized files. */
export const SEGMENT_SECONDS = 4 * 60;
/** @deprecated duration no longer forces a split under 25 Mo. */
export const LONG_AUDIO_SECONDS = Number.POSITIVE_INFINITY;
