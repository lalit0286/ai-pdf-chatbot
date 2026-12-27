"use client";

import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { getHealth } from "./get-health";

/** Shows whether the browser can really reach the API, polling every 10 seconds. */
export function ApiStatus() {
  const { data, isPending, isError, isFetching, refetch } = useQuery({
    queryKey: ["system", "health"],
    queryFn: ({ signal }) => getHealth(signal),
    refetchInterval: 10_000,
  });

  return (
    <section
      aria-label="API connection"
      className="flex min-h-20 max-w-xl items-center border-t pt-6"
    >
      {isPending ? (
        <div className="w-full space-y-2" role="status" aria-label="Checking the API connection">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-4 w-64" />
        </div>
      ) : isError ? (
        <div className="flex w-full items-center justify-between gap-6" role="alert">
          <div>
            <p className="text-destructive font-medium">Can’t reach the API</p>
            <p className="text-muted-foreground text-sm">
              Start it with <code className="font-mono text-[0.9em]">pnpm dev</code>, then try
              again.
            </p>
          </div>
          <Button variant="outline" size="sm" disabled={isFetching} onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <div role="status">
          <p className="text-success font-medium">API connected</p>
          <p className="text-muted-foreground text-sm">
            Running for {formatUptime(data.uptimeSeconds)}
          </p>
        </div>
      )}
    </section>
  );
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds} sec`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} hr ${Math.floor((seconds % 3600) / 60)} min`;
}
