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

/** Calls the API and validates the response, so callers never handle unchecked data. */
export async function apiRequest<T>(
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(new URL(path, env.NEXT_PUBLIC_API_URL), {
    ...init,
    credentials: "include",
  });
  // A proxy in front of the API can answer with HTML, so JSON is not guaranteed.
  const body: unknown = await res.json().catch(() => undefined);

  if (!res.ok) {
    const parsed = apiErrorResponseSchema.safeParse(body);
    if (parsed.success) throw new ApiError(res.status, parsed.data.error);
    throw new Error(`Unexpected ${res.status} response from the API`);
  }
  return schema.parse(body);
}
