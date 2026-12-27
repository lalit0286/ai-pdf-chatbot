import { describe, expect, it } from "vitest";
import { loginPathFor, safeReturnPath } from "./safe-return-path";

describe("safeReturnPath", () => {
  it.each([
    ["/dashboard", "/dashboard"],
    ["/documents/42?tab=pages#p3", "/documents/42?tab=pages#p3"],
    ["/a/../b", "/b"],
  ])("keeps the internal path %j", (input, expected) => {
    expect(safeReturnPath(input)).toBe(expected);
  });

  it.each([
    null,
    undefined,
    "",
    "dashboard",
    "https://evil.example",
    "//evil.example",
    "/\\evil.example",
    "/\t/evil.example",
    "\n//evil.example",
    "javascript:alert(1)",
    "/login",
    "/register?next=/x",
  ])("replaces %j with the dashboard", (input) => {
    expect(safeReturnPath(input)).toBe("/dashboard");
  });
});

describe("loginPathFor", () => {
  it("adds the return path, encoded", () => {
    expect(loginPathFor("/documents/1?q=a b")).toBe("/login?next=%2Fdocuments%2F1%3Fq%3Da%2520b");
    expect(loginPathFor("/dashboard")).toBe("/login");
  });
});
