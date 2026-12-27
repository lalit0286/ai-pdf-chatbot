import type { ReactNode } from "react";
import { RequireAuth } from "@/features/auth/route-guards";
import { AppShell } from "@/features/shell/app-shell";

/** Every page in this group is for signed-in users only, inside the app shell. */
export default function AppLayout({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <AppShell>{children}</AppShell>
    </RequireAuth>
  );
}
