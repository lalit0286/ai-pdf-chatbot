"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import {
  clearSession,
  getServerSessionSnapshot,
  getSessionSnapshot,
  onOtherTabMessage,
  refreshSession,
  subscribe,
  type SessionState,
} from "@/lib/auth/session";

export function useSession(): SessionState {
  return useSyncExternalStore(subscribe, getSessionSnapshot, getServerSessionSnapshot);
}

/**
 * Restores the session on page load through the refresh cookie, keeps tabs in
 * step, and empties the query cache whenever the user is signed out, so one
 * user's data is never shown to the next.
 */
export function SessionProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();

  useEffect(() => {
    // Concurrent calls share one request, so React's development double-run
    // of effects does not refresh twice (which would look like token reuse).
    if (getSessionSnapshot().status === "loading") void refreshSession();
  }, []);

  useEffect(() => {
    let previous = getSessionSnapshot().status;
    return subscribe(() => {
      const { status } = getSessionSnapshot();
      if (previous === "authenticated" && status !== "authenticated") queryClient.clear();
      previous = status;
    });
  }, [queryClient]);

  useEffect(
    () =>
      onOtherTabMessage((message) => {
        if (message.type === "signed-out") clearSession({ signedOut: true });
        else void refreshSession();
      }),
    [],
  );

  return children;
}
