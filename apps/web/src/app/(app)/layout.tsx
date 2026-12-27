import type { ReactNode } from "react";
import { RequireAuth } from "@/features/auth/route-guards";

/** Every page in this group is for signed-in users only. */
export default function AppLayout({ children }: { children: ReactNode }) {
  return <RequireAuth>{children}</RequireAuth>;
}
