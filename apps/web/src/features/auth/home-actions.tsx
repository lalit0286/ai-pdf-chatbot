"use client";

import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useSession } from "./session-provider";

/** Sign-in links for visitors, a dashboard link for signed-in users. */
export function HomeActions() {
  const session = useSession();

  if (session.status === "loading") {
    return <Skeleton className="h-9 w-48" aria-hidden />;
  }
  if (session.status === "authenticated") {
    return (
      <Button asChild>
        <Link href="/dashboard">Go to your dashboard</Link>
      </Button>
    );
  }
  return (
    <div className="flex flex-wrap gap-3">
      <Button asChild>
        <Link href="/register">Create an account</Link>
      </Button>
      <Button asChild variant="outline">
        <Link href="/login">Sign in</Link>
      </Button>
    </div>
  );
}
