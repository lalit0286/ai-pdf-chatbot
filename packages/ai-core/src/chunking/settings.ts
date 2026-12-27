import type { LengthMeasure } from "../text/length";

/**
 * Bumped whenever the algorithm changes in a way that would produce different
 * chunks from the same text and settings. Stored with every document's chunks,
 * together with the settings, so chunks made by an older version or with other
 * settings can be found and redone.
 */
export const CHUNKER_VERSION = 1;

export interface ChunkingSettings {
  /** Largest chunk, in the length measure's unit. */
  size: number;
  /** How much of the end of a chunk the next one repeats, in the same unit. */
  overlap: number;
}

export interface ChunkingOptions extends ChunkingSettings {
  length: LengthMeasure;
}

/** What gets stored with a document's chunks. */
export interface ChunkingRecord extends ChunkingSettings {
  lengthUnit: string;
  version: number;
}

/**
 * Defaults, in characters: about 250 tokens of English per chunk, small
 * enough to be about one idea, large enough to carry its context; and 15%
 * overlap, so a sentence cut at a boundary still appears whole in one chunk.
 */
export const DEFAULT_CHUNKING: ChunkingSettings = { size: 1000, overlap: 150 };

export const MIN_CHUNK_SIZE = 20;
export const MAX_CHUNK_SIZE = 100_000;

export class InvalidChunkingSettingsError extends Error {
  constructor(
    /** The setting at fault. */
    readonly field: keyof ChunkingSettings,
    message: string,
  ) {
    super(message);
    this.name = "InvalidChunkingSettingsError";
  }
}

/** Throws if the settings cannot work. Call at startup, not per document. */
export function validateChunkingSettings({ size, overlap }: ChunkingSettings): void {
  if (!Number.isInteger(size) || size < MIN_CHUNK_SIZE || size > MAX_CHUNK_SIZE) {
    throw new InvalidChunkingSettingsError(
      "size",
      `chunk size must be a whole number from ${MIN_CHUNK_SIZE} to ${MAX_CHUNK_SIZE}`,
    );
  }
  if (!Number.isInteger(overlap) || overlap < 0) {
    throw new InvalidChunkingSettingsError(
      "overlap",
      "chunk overlap must be a whole number, 0 or more",
    );
  }
  if (overlap >= size) {
    // Otherwise a chunk could repeat all of the previous one and never move on.
    throw new InvalidChunkingSettingsError(
      "overlap",
      "chunk overlap must be smaller than the chunk size",
    );
  }
}

export function chunkingRecord({ size, overlap, length }: ChunkingOptions): ChunkingRecord {
  return { size, overlap, lengthUnit: length.name, version: CHUNKER_VERSION };
}
