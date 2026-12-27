import Link from "next/link";
import type { ReactNode } from "react";
import { ThemeToggle } from "@/components/theme-toggle";
import { GuestOnly } from "@/features/auth/route-guards";

export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <GuestOnly>
      <div className="mx-auto flex min-h-dvh max-w-md flex-col px-6">
        <header className="flex h-16 items-center justify-between">
          <Link href="/" className="font-semibold tracking-tight">
            PDF Chat
          </Link>
          <ThemeToggle />
        </header>
        <main className="flex flex-1 flex-col justify-center pb-24">{children}</main>
      </div>
    </GuestOnly>
  );
}
