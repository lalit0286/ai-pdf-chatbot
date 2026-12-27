import { healthResponseSchema } from "@pdf-chat/shared";
import { apiRequest } from "@/lib/api-client";

export function getHealth(signal?: AbortSignal) {
  return apiRequest("/api/health", healthResponseSchema, { signal });
}
