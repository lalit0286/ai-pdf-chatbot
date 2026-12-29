import { describe, expect, it } from "vitest";
import { findCitations, splitCitations } from "./citations";

describe("findCitations", () => {
  it("finds single, adjacent and listed citations, each once, in order", () => {
    expect(findCitations("Rent is due [2]. Late fees apply [2][1]. See [1, 3].", 3)).toEqual({
      cited: [2, 1, 3],
      invalid: [],
    });
  });

  it("reports numbers with no passage as invalid", () => {
    expect(findCitations("A [1]. B [4]. C [0].", 2)).toEqual({ cited: [1], invalid: [4, 0] });
  });

  it("ignores brackets that are not citations", () => {
    expect(findCitations("An array [a] or [1.5] or [] or [ ].", 3)).toEqual({
      cited: [],
      invalid: [],
    });
  });
});

describe("splitCitations", () => {
  it("splits text and citations for rendering", () => {
    expect(splitCitations("Due on the 1st [1]. Fee [1; 2].", 2)).toEqual([
      { type: "text", text: "Due on the 1st " },
      { type: "citation", numbers: [1] },
      { type: "text", text: ". Fee " },
      { type: "citation", numbers: [1, 2] },
      { type: "text", text: "." },
    ]);
  });

  it("leaves a citation of a missing passage as plain text", () => {
    expect(splitCitations("See [9].", 2)).toEqual([{ type: "text", text: "See [9]." }]);
  });
});
