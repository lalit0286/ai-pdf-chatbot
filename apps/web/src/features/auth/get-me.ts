import { meResponseSchema } from "@pdf-chat/shared";
import { apiRequest } from "@/lib/api-client";

export const meQueryKey = ["auth", "me"] as const;

export function getMe(signal?: AbortSignal) {
  return apiRequest("/api/auth/me", meResponseSchema, { signal });
}
