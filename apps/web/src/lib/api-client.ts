import type { z } from "zod";
import { getAccessToken, refreshSession } from "./auth/session";
import { ApiError, sendBlobRequest, sendRequest, sendStreamRequest } from "./http";

export { ApiError } from "./http";

function withToken(init: RequestInit | undefined, token: string | null): RequestInit {
  if (!token) return { ...init };
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return { ...init, headers };
}

/**
 * Runs `attempt` with the current access token. On a 401 it refreshes the
 * token once and runs `attempt` once more. Parallel 401s share that single
 * refresh (see refreshSession). If the refresh fails, the session ends and
 * the original 401 is thrown.
 */
export async function withAuthRetry<T>(attempt: (token: string | null) => Promise<T>): Promise<T> {
  const used = getAccessToken();
  try {
    return await attempt(used);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    // If another request refreshed while this one was in flight, use its
    // token instead of rotating the refresh token again.
    const current = getAccessToken();
    const token = current && current !== used ? current : await refreshSession();
    if (!token) throw error;
    return attempt(token);
  }
}

/**
 * Calls the API as the signed-in user and validates the response, so callers
 * never handle unchecked data. Pass `null` as the schema for a 204.
 */
export function apiRequest<T>(
  path: string,
  schema: z.ZodType<T> | null,
  init?: RequestInit,
): Promise<T> {
  return withAuthRetry((token) => sendRequest(path, schema, withToken(init, token)));
}

/**
 * Fetches a file as the signed-in user. The token goes in the Authorization
 * header, never the URL, so it cannot leak through history, logs or Referer.
 */
export function apiBlob(path: string, init?: RequestInit): Promise<Blob> {
  return withAuthRetry((token) => sendBlobRequest(path, withToken(init, token)));
}

/**
 * Opens a streamed response as the signed-in user. A 401 refreshes the token
 * and retries before anything is read; the stream itself is never retried.
 */
export function apiStream(path: string, init?: RequestInit): Promise<Response> {
  return withAuthRetry((token) => sendStreamRequest(path, withToken(init, token)));
}
