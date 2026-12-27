"use client";

import { useQuery } from "@tanstack/react-query";
import { LogOut } from "lucide-react";
import { useState } from "react";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import { logout } from "@/features/auth/auth-api";
import { getMe, meQueryKey } from "@/features/auth/get-me";
import { useSession } from "@/features/auth/session-provider";

export function Dashboard() {
  const session = useSession();
  const [signingOut, setSigningOut] = useState(false);
  // The account as the server has it now, shown at once from the session and
  // refetched when the tab regains focus.
  const me = useQuery({
    queryKey: meQueryKey,
    queryFn: ({ signal }) => getMe(signal),
    enabled: session.status === "authenticated",
    staleTime: 0,
    ...(session.status === "authenticated" && { placeholderData: { user: session.user } }),
  });
  // RequireAuth renders this only for a signed-in user.
  if (session.status !== "authenticated") return null;
  const user = me.data?.user ?? session.user;

  async function signOut() {
    setSigningOut(true);
    try {
      // Clears the session here and in other tabs; RequireAuth then leaves the page.
      await logout();
    } catch {
      // logout() has already cleared the local session.
    }
  }

  return (
    <div className="mx-auto flex min-h-dvh max-w-5xl flex-col px-6">
      <header className="flex h-16 items-center justify-between gap-4">
        <span className="font-semibold tracking-tight">PDF Chat</span>
        <div className="flex items-center gap-2">
          <ThemeToggle />
          <Button variant="outline" size="sm" onClick={() => void signOut()} disabled={signingOut}>
            <LogOut aria-hidden />
            {signingOut ? "Signing out…" : "Sign out"}
          </Button>
        </div>
      </header>
      <main className="flex-1 py-16">
        <h1 className="text-3xl font-semibold tracking-tight">Hello, {user.name}</h1>
        <p className="text-muted-foreground mt-2">
          Signed in as <span className="text-foreground">{user.email}</span>
        </p>
      </main>
    </div>
  );
}
