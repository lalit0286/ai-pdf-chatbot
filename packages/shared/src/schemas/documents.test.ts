import { describe, expect, it } from "vitest";
import { DOCUMENT_STATUS_LABELS, documentListQuerySchema, documentSchema } from "./documents";

describe("documentListQuerySchema", () => {
  it("applies defaults and coerces numbers from the query string", () => {
    expect(documentListQuerySchema.parse({})).toEqual({ page: 1, pageSize: 20 });
    expect(documentListQuerySchema.parse({ page: "3", pageSize: "50" })).toMatchObject({
      page: 3,
      pageSize: 50,
    });
  });

  it("trims the search and treats a blank one as no filter", () => {
    expect(documentListQuerySchema.parse({ q: "  report " }).q).toBe("report");
    expect(documentListQuerySchema.parse({ q: "   " }).q).toBeUndefined();
  });

  it.each([
    { page: "0" },
    { pageSize: "101" },
    { page: "1.5" },
    { status: "DONE" },
    { q: "x".repeat(201) },
  ])("rejects %j", (query) => {
    expect(documentListQuerySchema.safeParse(query).success).toBe(false);
  });
});

describe("documents", () => {
  it("labels statuses honestly: extracted text is not 'ready'", () => {
    expect(DOCUMENT_STATUS_LABELS.PENDING).toBe("Queued");
    expect(DOCUMENT_STATUS_LABELS.EXTRACTED).toBe("Text extracted");
    expect(DOCUMENT_STATUS_LABELS.EXTRACTED).not.toMatch(/ready|processed/i);
  });

  it("has no storage key in the API shape", () => {
    expect(Object.keys(documentSchema.shape)).not.toContain("storageKey");
  });
});
