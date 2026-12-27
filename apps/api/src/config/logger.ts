import { pino, type Logger } from "pino";
import type { Env } from "./env";

/** JSON logs everywhere except local development, where they are pretty-printed. */
export function createLogger(env: Pick<Env, "NODE_ENV" | "LOG_LEVEL">): Logger {
  return pino({
    level: env.LOG_LEVEL,
    redact: {
      // Request bodies are never logged (see request-logger.ts). These paths
      // are a second line of defence for anything that logs an object by mistake.
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'res.headers["set-cookie"]',
        "*.password",
        "*.passwordHash",
        "*.accessToken",
        "*.refreshToken",
        "*.token",
        "*.tokenHash",
        "*.apiKey",
        "*.EMBEDDING_API_KEY",
        'req.headers["x-goog-api-key"]',
      ],
      censor: "[redacted]",
    },
    ...(env.NODE_ENV === "development" && {
      transport: {
        target: "pino-pretty",
        options: { translateTime: "HH:MM:ss", ignore: "pid,hostname" },
      },
    }),
  });
}
