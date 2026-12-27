import { apiErrorResponseSchema, type ApiErrorResponse } from "@pdf-chat/shared";
import type { z } from "zod";
import { env } from "./env";

/** An error the API reported deliberately, carrying its stable code. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiErrorResponse["error"],
  ) {
    super(body.message);
    this.name = "ApiError";
  }
}

/**
 * One request to the API, with the response validated against `schema`.
 * No authentication logic: see api-client.ts for that. Pass `null` as the
 * schema for responses without a body (204).
 */
export async function sendRequest<T>(
  path: string,
  schema: z.ZodType<T> | null,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(new URL(path, env.NEXT_PUBLIC_API_URL), {
    ...init,
    // Sends the refresh cookie to /api/auth; other paths have no cookies.
    credentials: "include",
  });
  // A proxy in front of the API can answer with HTML, so JSON is not guaranteed.
  const body: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);

  if (!res.ok) {
    const parsed = apiErrorResponseSchema.safeParse(body);
    if (parsed.success) throw new ApiError(res.status, parsed.data.error);
    throw new Error(`Unexpected ${res.status} response from the API`);
  }
  return schema ? schema.parse(body) : (undefined as T);
}

export function jsonBody(value: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  };
}
