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

/** An absolute URL for an API path. */
export function apiUrl(path: string): URL {
  return new URL(path, env.NEXT_PUBLIC_API_URL);
}

/** The error to throw for a failed response, given its (possibly missing) body. */
export function errorFromResponse(status: number, body: unknown): Error {
  const parsed = apiErrorResponseSchema.safeParse(body);
  if (parsed.success) return new ApiError(status, parsed.data.error);
  return new Error(`Unexpected ${status} response from the API`);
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
  const res = await fetch(apiUrl(path), {
    ...init,
    // Sends the refresh cookie to /api/auth; other paths have no cookies.
    credentials: "include",
  });
  // A proxy in front of the API can answer with HTML, so JSON is not guaranteed.
  const body: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);

  if (!res.ok) throw errorFromResponse(res.status, body);
  return schema ? schema.parse(body) : (undefined as T);
}

/** A request whose successful response is a file. */
export async function sendBlobRequest(path: string, init?: RequestInit): Promise<Blob> {
  const res = await fetch(apiUrl(path), init);
  if (!res.ok) throw errorFromResponse(res.status, await res.json().catch(() => undefined));
  return res.blob();
}

export function jsonBody(value: unknown): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  };
}

/**
 * A request whose successful response is read as a stream (Server-Sent
 * Events). Errors before the stream starts are ordinary JSON errors.
 */
export async function sendStreamRequest(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(apiUrl(path), init);
  if (!res.ok) throw errorFromResponse(res.status, await res.json().catch(() => undefined));
  return res;
}
