import { describe, expect, it } from "vitest";
import { isDatabaseUnavailable } from "./errors";
import { Prisma } from "./generated/prisma/client";

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError("failed", { code, clientVersion: "7.10.1" });

describe("isDatabaseUnavailable", () => {
  it.each([
    ["server unreachable", prismaError("P1001")],
    ["login refused", prismaError("P1010")],
    ["database missing", prismaError("P1003")],
    ["connection pool timeout", prismaError("P2024")],
    ["initialization failure", new Prisma.PrismaClientInitializationError("down", "7.10.1")],
    [
      "node-postgres connection timeout",
      new Error("Connection terminated due to connection timeout"),
    ],
    [
      "a wrapped refusal",
      new Error("query failed", {
        cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
      }),
    ],
  ])("is true for %s", (_name, error) => {
    expect(isDatabaseUnavailable(error)).toBe(true);
  });

  it.each([
    ["a unique violation", prismaError("P2002")],
    ["a missing record", prismaError("P2025")],
    ["an ordinary bug", new TypeError("cannot read properties of undefined")],
    ["something that is not an error", "connection timeout"],
    ["nothing", undefined],
  ])("is false for %s", (_name, error) => {
    expect(isDatabaseUnavailable(error)).toBe(false);
  });
});
