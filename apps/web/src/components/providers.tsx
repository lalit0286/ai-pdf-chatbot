"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider, useTheme } from "next-themes";
import { useState, type ReactNode } from "react";
import { Toaster } from "sonner";
import { SessionProvider } from "@/features/auth/session-provider";

export function Providers({ children }: { children: ReactNode }) {
  // Created in state, not at module scope, so server renders never share a cache between users.
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: 1 } } }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider attribute="class" defaultTheme="system" disableTransitionOnChange>
        <SessionProvider>{children}</SessionProvider>
        <ThemedToaster />
      </ThemeProvider>
    </QueryClientProvider>
  );
}

/** Toasts follow the site theme. */
function ThemedToaster() {
  const { resolvedTheme } = useTheme();
  return <Toaster theme={resolvedTheme === "dark" ? "dark" : "light"} richColors closeButton />;
}
