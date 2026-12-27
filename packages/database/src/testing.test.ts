import { describe, expect, it } from "vitest";
import { resolveTestDatabaseUrl } from "./testing";

const DEV = "postgresql://pdf_chat:pdf_chat@localhost:5432/pdf_chat";

describe("resolveTestDatabaseUrl", () => {
  it("accepts a separate test database", () => {
    const url = "postgresql://pdf_chat:pdf_chat@localhost:5432/pdf_chat_test";
    expect(resolveTestDatabaseUrl({ TEST_DATABASE_URL: url, DATABASE_URL: DEV })).toBe(url);
  });

  it("refuses when it is missing", () => {
    expect(() => resolveTestDatabaseUrl({ DATABASE_URL: DEV })).toThrow(/not set/);
  });

  it.each([
    ["the identical URL", DEV],
    ["another loopback name", "postgresql://pdf_chat:pdf_chat@127.0.0.1:5432/pdf_chat"],
    ["the default port left out", "postgres://other:secret@localhost/pdf_chat?sslmode=disable"],
  ])("refuses %s as the development database", (_label, url) => {
    expect(() => resolveTestDatabaseUrl({ TEST_DATABASE_URL: url, DATABASE_URL: DEV })).toThrow(
      /same database/,
    );
  });

  it('refuses a database name without "test"', () => {
    const url = "postgresql://pdf_chat:pdf_chat@localhost:5432/pdf_chat_copy";
    expect(() => resolveTestDatabaseUrl({ TEST_DATABASE_URL: url, DATABASE_URL: DEV })).toThrow(
      /must contain "test"/,
    );
  });

  it("refuses a non-PostgreSQL URL without echoing it", () => {
    const load = () => resolveTestDatabaseUrl({ TEST_DATABASE_URL: "mysql://u:hunter2@h/test" });
    expect(load).toThrow(/postgresql:\/\//);
    expect(load).not.toThrow(/hunter2/);
  });
});
