import {
  authSessionResponseSchema,
  type AuthSessionResponse,
  type LoginRequest,
  type RegisterRequest,
} from "@pdf-chat/shared";
import { applySession, broadcast, clearSession } from "@/lib/auth/session";
import { jsonBody, sendRequest } from "@/lib/http";

async function startSession(path: string, body: unknown): Promise<AuthSessionResponse> {
  const session = await sendRequest(path, authSessionResponseSchema, jsonBody(body));
  applySession(session);
  // Other open tabs pick up the new session through their own refresh.
  broadcast({ type: "signed-in" });
  return session;
}

export const register = (input: RegisterRequest) => startSession("/api/auth/register", input);
export const login = (input: LoginRequest) => startSession("/api/auth/login", input);

/**
 * Ends the session on the server, then here and in every other tab. The local
 * session is cleared even if the server cannot be reached, so the button
 * always works; the refresh cookie then simply expires.
 */
export async function logout(): Promise<void> {
  try {
    await sendRequest("/api/auth/logout", null, jsonBody({}));
  } finally {
    clearSession({ signedOut: true });
    broadcast({ type: "signed-out" });
  }
}
