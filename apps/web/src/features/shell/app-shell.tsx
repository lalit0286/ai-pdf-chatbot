"use client";

import { FileText, LayoutDashboard, LogOut, Menu, Search } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { ThemeToggle } from "@/components/theme-toggle";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
  SheetContent,
} from "@/components/ui/dialog";
import { logout } from "@/features/auth/auth-api";
import { useSession } from "@/features/auth/session-provider";
import { cn } from "@/lib/utils";

/** Only pages that exist. Conversations join when they do. */
const NAV = [
  { href: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { href: "/documents", label: "Documents", icon: FileText },
  { href: "/search", label: "Search", icon: Search },
] as const;

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Main" className="flex flex-col gap-1 p-3">
      {NAV.map(({ href, label, icon: Icon }) => {
        const active = pathname === href || pathname.startsWith(`${href}/`);
        return (
          <Link
            key={href}
            href={href}
            onClick={onNavigate}
            aria-current={active ? "page" : undefined}
            className={cn(
              "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
              active
                ? "bg-accent text-accent-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
          >
            <Icon className="size-4" aria-hidden />
            {label}
          </Link>
        );
      })}
    </nav>
  );
}

function AccountFooter() {
  const session = useSession();
  const [signingOut, setSigningOut] = useState(false);
  if (session.status !== "authenticated") return null;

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
    <div className="mt-auto border-t p-3">
      <div className="px-3 pb-3">
        <p className="truncate text-sm font-medium">{session.user.name}</p>
        <p className="text-muted-foreground truncate text-xs">{session.user.email}</p>
      </div>
      <div className="flex items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          className="flex-1"
          onClick={() => void signOut()}
          disabled={signingOut}
        >
          <LogOut aria-hidden />
          {signingOut ? "Signing out…" : "Sign out"}
        </Button>
        <ThemeToggle />
      </div>
    </div>
  );
}

const Brand = () => (
  <Link href="/dashboard" className="font-semibold tracking-tight">
    PDF Chat
  </Link>
);

/** Sidebar on wide screens; a top bar with a slide-in menu on narrow ones. */
export function AppShell({ children }: { children: ReactNode }) {
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <div className="min-h-dvh md:grid md:grid-cols-[15rem_1fr]">
      <aside className="bg-card hidden md:sticky md:top-0 md:flex md:h-dvh md:flex-col md:border-r">
        <div className="flex h-16 items-center px-6">
          <Brand />
        </div>
        <NavLinks />
        <AccountFooter />
      </aside>

      <header className="bg-background/95 sticky top-0 z-40 flex h-14 items-center gap-3 border-b px-4 backdrop-blur md:hidden">
        <Dialog open={menuOpen} onOpenChange={setMenuOpen}>
          <DialogTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="Open menu">
              <Menu aria-hidden />
            </Button>
          </DialogTrigger>
          <SheetContent>
            <div className="flex h-14 items-center px-6">
              <DialogTitle asChild>
                <span className="font-semibold tracking-tight">PDF Chat</span>
              </DialogTitle>
              <DialogDescription className="sr-only">Navigation</DialogDescription>
            </div>
            <NavLinks onNavigate={() => setMenuOpen(false)} />
            <AccountFooter />
          </SheetContent>
        </Dialog>
        <Brand />
      </header>

      <main className="min-w-0 px-4 py-8 sm:px-8">
        <div className="mx-auto max-w-5xl">{children}</div>
      </main>
    </div>
  );
}
