import { describe, expect, it } from "vitest";
import { apiErrorResponseSchema } from "./error";

describe("apiErrorResponseSchema", () => {
  it("accepts an error with and without details", () => {
    const error = { code: "VALIDATION_ERROR", message: "Invalid input", requestId: "r1" };
    expect(apiErrorResponseSchema.safeParse({ error }).success).toBe(true);
    expect(
      apiErrorResponseSchema.safeParse({
        error: { ...error, details: [{ path: "email", message: "Required" }] },
      }).success,
    ).toBe(true);
  });

  it("rejects a code outside the contract", () => {
    const error = { code: "SOMETHING_ELSE", message: "x", requestId: "r1" };
    expect(apiErrorResponseSchema.safeParse({ error }).success).toBe(false);
  });
});
