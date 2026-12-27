// The browser's session, outside React so the API client can use it too.
//
// The access token lives only in this module's memory: never localStorage or
// sessionStorage, so it is gone when the tab closes and a reload restores it
// through the HttpOnly refresh cookie.
import {
  authSessionResponseSchema,
  type AuthSessionResponse,
  type AuthUser,
} from "@pdf-chat/shared";
import { ApiError, jsonBody, sendRequest } from "../http";

export type SessionState =
  | { status: "loading" }
  | { status: "authenticated"; user: AuthUser }
  /** `signedOut` is true after a deliberate logout, false when the session expired. */
  | { status: "unauthenticated"; signedOut: boolean };

const LOADING: SessionState = { status: "loading" };

let state: SessionState = LOADING;
let accessToken: string | null = null;
const listeners = new Set<() => void>();

function setState(next: SessionState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const getSessionSnapshot = (): SessionState => state;
/** The server never knows the session: it renders the loading state. */
export const getServerSessionSnapshot = (): SessionState => LOADING;
export const getAccessToken = (): string | null => accessToken;

export function applySession(session: AuthSessionResponse): void {
  accessToken = session.accessToken;
  setState({ status: "authenticated", user: session.user });
}

export function clearSession({ signedOut }: { signedOut: boolean }): void {
  accessToken = null;
  setState({ status: "unauthenticated", signedOut });
}

// --- cross-tab coordination --------------------------------------------------

const CHANNEL = "pdf-chat:auth";
type AuthMessage = { type: "signed-in" } | { type: "signed-out" };

let channel: BroadcastChannel | null = null;
function getChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  channel ??= new BroadcastChannel(CHANNEL);
  return channel;
}

/** Tells the other open tabs. A tab never receives its own messages. */
export function broadcast(message: AuthMessage): void {
  getChannel()?.postMessage(message);
}

/** Runs `handler` for messages from other tabs. Returns an unsubscribe function. */
export function onOtherTabMessage(handler: (message: AuthMessage) => void): () => void {
  const target = getChannel();
  if (!target) return () => undefined;
  const listener = (event: MessageEvent<unknown>) => {
    const data = event.data as Partial<AuthMessage> | null;
    if (data?.type === "signed-in" || data?.type === "signed-out") handler({ type: data.type });
  };
  target.addEventListener("message", listener);
  return () => target.removeEventListener("message", listener);
}

/**
 * Runs `task` while holding a lock shared by every tab of this origin.
 *
 * Each refresh token works once. If two tabs sent the same cookie at the same
 * moment, the server would see the second as reuse and end the session. With
 * the lock the second tab waits, and its request then carries the cookie the
 * first tab's refresh just set.
 */
function withCrossTabLock<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && "locks" in navigator) {
    return navigator.locks.request("pdf-chat:refresh", task);
  }
  return task();
}

let inFlight: Promise<string | null> | null = null;

/**
 * Exchanges the refresh cookie for a new access token. Concurrent callers in
 * this tab share one request. Resolves to the new token, or null when there
 * is no valid session (the state is then unauthenticated).
 */
export function refreshSession(): Promise<string | null> {
  inFlight ??= withCrossTabLock(async () => {
    try {
      const session = await sendRequest(
        "/api/auth/refresh",
        authSessionResponseSchema,
        jsonBody({}),
      );
      applySession(session);
      return session.accessToken;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        clearSession({ signedOut: false });
        return null;
      }
      // Network failure or a server error: the session may well still be
      // valid, but there is nothing to show until the API answers.
      if (state.status === "loading") clearSession({ signedOut: false });
      return null;
    }
  }).finally(() => {
    inFlight = null;
  });
  return inFlight;
}

/** For tests only: back to the initial state. */
export function resetSessionForTests(): void {
  accessToken = null;
  inFlight = null;
  state = LOADING;
  listeners.clear();
}
