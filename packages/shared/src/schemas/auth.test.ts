import { describe, expect, it } from "vitest";
import { emailSchema, loginRequestSchema, registerRequestSchema } from "./auth";

const valid = { name: "Ann", email: "ann@example.com", password: "correct horse battery" };

describe("emailSchema", () => {
  it("trims and lower-cases", () => {
    expect(emailSchema.parse("  Ann.Lee@Example.COM ")).toBe("ann.lee@example.com");
  });

  it.each(["", "ann", "ann@", "@example.com"])("rejects %j", (value) => {
    expect(emailSchema.safeParse(value).success).toBe(false);
  });
});

describe("registerRequestSchema", () => {
  it("accepts a long password with no composition rules", () => {
    expect(registerRequestSchema.safeParse(valid).success).toBe(true);
  });

  it("counts characters, not UTF-16 units", () => {
    // 14 emoji are 28 UTF-16 units but only 14 characters: too short.
    const result = registerRequestSchema.safeParse({ ...valid, password: "🔒".repeat(14) });
    expect(result.success).toBe(false);
    expect(registerRequestSchema.safeParse({ ...valid, password: "🔒".repeat(15) }).success).toBe(
      true,
    );
  });

  it.each([
    ["too short", "a".repeat(14)],
    ["too long", "a".repeat(129)],
  ])("rejects a password that is %s", (_label, password) => {
    expect(registerRequestSchema.safeParse({ ...valid, password }).success).toBe(false);
  });

  it("rejects a blank name", () => {
    expect(registerRequestSchema.safeParse({ ...valid, name: "   " }).success).toBe(false);
  });
});

describe("loginRequestSchema", () => {
  it("does not apply the new-password length policy", () => {
    expect(loginRequestSchema.safeParse({ email: valid.email, password: "short" }).success).toBe(
      true,
    );
  });
});
