import { z } from "zod";

export const healthResponseSchema = z.object({
  status: z.literal("ok"),
  uptimeSeconds: z.number().nonnegative(),
  timestamp: z.iso.datetime(),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;

/**
 * GET /api/health/ready when every dependency answers. When one does not, the
 * endpoint returns 503 with the standard error body (code SERVICE_UNAVAILABLE).
 */
export const readinessResponseSchema = z.object({
  status: z.literal("ready"),
  checks: z.object({ database: z.literal("up") }),
});

export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;
