import { describe, expect, it } from "vitest";
import { characters } from "../text/length";
import { CHUNKER_VERSION, chunkingRecord, validateChunkingSettings } from "./settings";

describe("validateChunkingSettings", () => {
  it("accepts sensible settings", () => {
    expect(() => validateChunkingSettings({ size: 1000, overlap: 200 })).not.toThrow();
    expect(() => validateChunkingSettings({ size: 1000, overlap: 0 })).not.toThrow();
  });

  it.each([
    [{ size: 10, overlap: 0 }, /chunk size/],
    [{ size: 1000.5, overlap: 0 }, /chunk size/],
    [{ size: 1000, overlap: -1 }, /overlap/],
    [{ size: 1000, overlap: 1000 }, /smaller than the chunk size/],
    [{ size: 1000, overlap: 1500 }, /smaller than the chunk size/],
  ])("rejects %j", (settings, message) => {
    expect(() => validateChunkingSettings(settings)).toThrow(message);
  });

  it("records the settings with the unit and version", () => {
    expect(chunkingRecord({ size: 800, overlap: 100, length: characters })).toEqual({
      size: 800,
      overlap: 100,
      lengthUnit: "characters",
      version: CHUNKER_VERSION,
    });
  });
});
