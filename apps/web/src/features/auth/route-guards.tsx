"use client";

import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { loginPathFor, safeReturnPath } from "@/lib/safe-return-path";
import { SessionPending } from "./session-pending";
import { useSession } from "./session-provider";

const currentPath = () => `${window.location.pathname}${window.location.search}`;

/**
 * Renders its children only for a signed-in user. Everyone else sees a
 * placeholder, never the protected content, and is sent to the login page,
 * which brings them back here afterwards.
 *
 * A convenience, not a security boundary: the API checks the token on every
 * request.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const session = useSession();
  const router = useRouter();

  useEffect(() => {
    if (session.status !== "unauthenticated") return;
    // After a deliberate logout, do not offer to return to the page.
    router.replace(session.signedOut ? "/login" : loginPathFor(currentPath()));
  }, [session, router]);

  return session.status === "authenticated" ? children : <SessionPending />;
}

/** For the login and registration pages: signed-in users go straight on. */
export function GuestOnly({ children }: { children: ReactNode }) {
  const session = useSession();
  const router = useRouter();

  useEffect(() => {
    if (session.status !== "authenticated") return;
    router.replace(safeReturnPath(new URLSearchParams(window.location.search).get("next")));
  }, [session, router]);

  return session.status === "unauthenticated" ? children : <SessionPending />;
}
