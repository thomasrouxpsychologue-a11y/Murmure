/** Structured speaker diarization (precision-first). */

export type SpeakerId = string;

export type DiarizationSpeaker = {
  id: SpeakerId;
  /** Editable display name (Locuteur 1, Thomas, …). */
  label: string;
};

export type DiarizationSegment = {
  id: string;
  speakerId: SpeakerId;
  /** Seconds from start of the full audio. */
  start: number;
  end: number;
  text: string;
  /** 0–1 when the backend provides it. */
  confidence?: number;
  /** True when this interval overlaps another speaker. */
  overlap?: boolean;
  /** True when duration is under the short-turn threshold. */
  shortTurn?: boolean;
};

export type DiarizationMethod =
  | "gpt-4o-transcribe-diarize"
  | "pyannote-whisperx"
  | "demo";

export type DiarizationResult = {
  title: string;
  createdAt: string;
  method: DiarizationMethod | string;
  speakers: DiarizationSpeaker[];
  segments: DiarizationSegment[];
  durationSec: number;
  /** Raw segment count before any UI merge. */
  rawSegmentCount: number;
  /** People the user listed as present before the import. */
  people?: string[];
};

export type RawDiarizedSegment = {
  speaker: string;
  text: string;
  start?: number;
  end?: number;
  confidence?: number;
  /** Measured [start, end] of each word of `text`, flattened. */
  wordTimes?: number[];
};
