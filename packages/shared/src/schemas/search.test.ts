import { describe, expect, it } from "vitest";
import { SEARCH_QUESTION_MAX_LENGTH, searchRequestSchema } from "./search";

const ID = "01a2bd48-2104-721a-a7e2-ec31f0ccc314";

describe("searchRequestSchema", () => {
  it("trims the question and leaves the optional fields out", () => {
    expect(searchRequestSchema.parse({ question: "  how hot?  " })).toEqual({
      question: "how hot?",
    });
  });

  it("accepts a document list and topK", () => {
    expect(searchRequestSchema.parse({ question: "q", documentIds: [ID], topK: 8 })).toEqual({
      question: "q",
      documentIds: [ID],
      topK: 8,
    });
  });

  it.each([
    { question: "   " },
    { question: "x".repeat(SEARCH_QUESTION_MAX_LENGTH + 1) },
    { question: "q", documentIds: [] },
    { question: "q", documentIds: ["not-a-uuid"] },
    { question: "q", topK: 0 },
    { question: "q", topK: 21 },
    { question: "q", topK: 2.5 },
    {},
  ])("rejects %j", (body) => {
    expect(searchRequestSchema.safeParse(body).success).toBe(false);
  });
});
