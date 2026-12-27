import { describe, expect, it } from "vitest";
import { describeError } from "./safe-error";

describe("describeError", () => {
  it("keeps the message of ordinary errors, shortened", () => {
    const described = describeError(new Error(`disk full ${"x".repeat(1000)}`));
    expect(described).toMatchObject({ name: "Error" });
    expect(String(described["message"])).toHaveLength(500);
  });

  it("drops the message of Prisma errors, which can quote chunk text", () => {
    const error = new Error("Invalid invocation: { content: 'SECRET DOCUMENT TEXT' }");
    error.name = "PrismaClientValidationError";
    Object.assign(error, { code: "P2000" });
    expect(JSON.stringify(describeError(error))).not.toContain("SECRET");
    expect(describeError(error)).toMatchObject({
      name: "PrismaClientValidationError",
      code: "P2000",
    });
  });

  it("copes with things that are not errors", () => {
    expect(describeError("text")).toEqual({ type: "string" });
  });
});
