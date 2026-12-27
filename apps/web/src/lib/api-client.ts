import type { z } from "zod";
import { getAccessToken, refreshSession } from "./auth/session";
import { ApiError, sendRequest } from "./http";

export { ApiError } from "./http";

function withToken(init: RequestInit | undefined, token: string | null): RequestInit {
  if (!token) return { ...init };
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return { ...init, headers };
}

/**
 * Calls the API as the signed-in user and validates the response, so callers
 * never handle unchecked data.
 *
 * On a 401 it refreshes the access token once and retries the request once.
 * Parallel 401s share that single refresh (see refreshSession). If the
 * refresh fails, the session ends and the original 401 is thrown.
 */
export async function apiRequest<T>(
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit,
): Promise<T> {
  const used = getAccessToken();
  try {
    return await sendRequest(path, schema, withToken(init, used));
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 401) throw error;
    // If another request refreshed while this one was in flight, use its
    // token instead of rotating the refresh token again.
    const current = getAccessToken();
    const token = current && current !== used ? current : await refreshSession();
    if (!token) throw error;
    return sendRequest(path, schema, withToken(init, token));
  }
}
