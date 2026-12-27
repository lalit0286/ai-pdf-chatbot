import { describe, expect, it } from "vitest";
import { pageSize, toPage } from "./pagination";

describe("pageSize", () => {
  it("defaults to 20", () => {
    expect(pageSize(undefined)).toBe(20);
  });

  it.each([0, 101, 1.5, Number.NaN])("rejects %s", (limit) => {
    expect(() => pageSize(limit)).toThrow(RangeError);
  });
});

describe("toPage", () => {
  const at = new Date("2026-01-01T00:00:00Z");
  const rows = ["c", "b", "a"].map((id) => ({ id, at }));

  it("returns a cursor when an extra row was fetched", () => {
    expect(toPage(rows, 2, (row) => row.at)).toEqual({
      items: rows.slice(0, 2),
      nextCursor: { at, id: "b" },
    });
  });

  it("returns no cursor on the last page", () => {
    expect(toPage(rows, 3, (row) => row.at).nextCursor).toBeNull();
  });
});
