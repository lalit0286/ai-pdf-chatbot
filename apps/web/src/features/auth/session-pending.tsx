import { Skeleton } from "@/components/ui/skeleton";

/** Shown while the session is unknown, instead of content that might not be allowed. */
export function SessionPending() {
  return (
    <div
      className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-3 px-6"
      role="status"
      aria-live="polite"
    >
      <span className="sr-only">Checking your session…</span>
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-4 w-64" />
    </div>
  );
}
