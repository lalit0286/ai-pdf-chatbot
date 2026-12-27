/**
 * An error described for the logs without its message when the message could
 * contain document text. Prisma's errors quote the failing call's arguments,
 * and those arguments are chunk text; so for them keep only the name, the
 * error code (P2002 and so on) and the stack's first frames.
 */
export function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { type: typeof error };
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  const isPrisma = error.name.startsWith("PrismaClient");
  return {
    name: error.name,
    ...(code && { code }),
    ...(isPrisma ? {} : { message: error.message.slice(0, 500) }),
    stack: error.stack
      ?.split("\n")
      .slice(isPrisma ? 1 : 0, 6)
      .join("\n"),
  };
}
