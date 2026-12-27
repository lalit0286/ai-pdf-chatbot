import { z } from "zod";

/** True for "https://app.example.com", false for wildcards, paths and trailing slashes. */
function isWebOrigin(value: string): boolean {
  return /^https?:/.test(value) && URL.canParse(value) && new URL(value).origin === value;
}

const origin = z.string().refine(isWebOrigin, {
  error: "must be bare origins such as https://app.example.com (no path or trailing slash)",
});

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  CORS_ORIGINS: z
    .string()
    .default("http://localhost:3000")
    .transform((value) => value.split(",").map((item) => item.trim()))
    .pipe(z.array(origin).min(1)),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  TRUST_PROXY_HOPS: z.coerce.number().int().nonnegative().default(0),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  // Required, no default: a silent fallback could point the API at the wrong database.
  DATABASE_URL: z.url({
    protocol: /^postgres(ql)?$/,
    error: "must be a postgresql:// connection URL",
  }),
  /** How long GET /api/health/ready waits for the database before answering 503. */
  DATABASE_READY_TIMEOUT_MS: z.coerce.number().int().positive().default(2_000),
});

export type Env = z.infer<typeof envSchema>;

/** Parses configuration once at startup, reporting every problem at the same time. */
export function loadEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    // Names and reasons only: values could be secrets.
    const problems = result.error.issues.map(
      (issue) => `  - ${issue.path.join(".")}: ${issue.message}`,
    );
    throw new Error(`Invalid environment configuration:\n${problems.join("\n")}`);
  }
  return result.data;
}
