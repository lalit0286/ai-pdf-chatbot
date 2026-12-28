import { DOCUMENT_STATUSES, type DocumentDto, type DocumentStatus } from "@pdf-chat/shared";
import { describe, expect, it } from "vitest";
import { isInProgress, POLL_INTERVAL_MS, pollWhileInProgress } from "./documents-api";

const withStatus = (status: DocumentStatus): DocumentDto => ({
  id: "0193f1a2-0000-7000-8000-000000000001",
  filename: "a.pdf",
  mimeType: "application/pdf",
  fileSize: 10,
  status,
  pageCount: null,
  processingError: null,
  embeddedAt: null,
  needsReindex: false,
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
});

describe("polling", () => {
  it("treats every status before Ready or Failed as in progress", () => {
    expect(DOCUMENT_STATUSES.filter((s: DocumentStatus) => isInProgress(s))).toEqual([
      "PENDING",
      "PROCESSING",
      "EXTRACTED",
      "EMBEDDING",
    ]);
  });

  it("polls while any document is in progress, and stops when none is", () => {
    expect(pollWhileInProgress(undefined)).toBe(false);
    expect(pollWhileInProgress([])).toBe(false);
    expect(pollWhileInProgress([withStatus("READY"), withStatus("FAILED")])).toBe(false);
    expect(pollWhileInProgress([withStatus("READY"), withStatus("EMBEDDING")])).toBe(
      POLL_INTERVAL_MS,
    );
    expect(pollWhileInProgress([withStatus("EXTRACTED")])).toBe(POLL_INTERVAL_MS);
    expect(pollWhileInProgress([withStatus("PENDING")])).toBe(POLL_INTERVAL_MS);
  });
});
