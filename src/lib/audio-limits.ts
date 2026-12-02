/** Soft limit per Whisper request (margin under 25 Mo). */
export const WHISPER_CHUNK_BYTES = 18 * 1024 * 1024;
/**
 * Client starts splitting earlier: long Plaud mp3s stay under 18 Mo but
 * still timeout the host gateway during a single Whisper call.
 */
export const CLIENT_CHUNK_BYTES = 6 * 1024 * 1024;
/** Hard limit for a single Murmure upload (before / after client split). */
export const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
/** Target seconds per segment — short enough for Whisper + gateway. */
export const SEGMENT_SECONDS = 2 * 60;
/** Split when duration exceeds this, even if the file is "small". */
export const LONG_AUDIO_SECONDS = 2 * 60;
