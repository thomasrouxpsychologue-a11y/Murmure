/** Soft limit per Whisper request (margin under 25 Mo). */
export const WHISPER_CHUNK_BYTES = 18 * 1024 * 1024;
/** Hard limit for a single Murmure upload (before / after client split). */
export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
/** Target seconds per client/server segment. */
export const SEGMENT_SECONDS = 10 * 60;
