"use client";

import { useQuery } from "@tanstack/react-query";
import { FileText, Upload } from "lucide-react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { getMe, meQueryKey } from "@/features/auth/get-me";
import { useSession } from "@/features/auth/session-provider";
import {
  documentListKey,
  listDocuments,
  pollWhileInProgress,
} from "@/features/documents/documents-api";
import { formatBytes, formatDate } from "@/features/documents/format";
import { StatusBadge } from "@/features/documents/status-badge";

const RECENT = { page: 1, pageSize: 5 };

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2 rounded-lg border p-4">
      <p className="text-muted-foreground text-sm">{label}</p>
      {children}
    </div>
  );
}

export function Dashboard() {
  const session = useSession();
  // The account as the server has it now, shown at once from the session and
  // refetched when the tab regains focus.
  const me = useQuery({
    queryKey: meQueryKey,
    queryFn: ({ signal }) => getMe(signal),
    enabled: session.status === "authenticated",
    staleTime: 0,
    ...(session.status === "authenticated" && { placeholderData: { user: session.user } }),
  });
  const documents = useQuery({
    queryKey: documentListKey(RECENT),
    queryFn: ({ signal }) => listDocuments(RECENT, signal),
    enabled: session.status === "authenticated",
    refetchInterval: (query) => pollWhileInProgress(query.state.data?.items),
  });
  // RequireAuth renders this only for a signed-in user.
  if (session.status !== "authenticated") return null;
  const user = me.data?.user ?? session.user;
  const data = documents.data;

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-3xl font-semibold tracking-tight">Hello, {user.name}</h1>
          <p className="text-muted-foreground mt-1">
            Signed in as <span className="text-foreground">{user.email}</span>
          </p>
        </div>
        <Button asChild>
          <Link href="/documents">
            <Upload aria-hidden />
            Upload PDFs
          </Link>
        </Button>
      </div>

      {documents.isError ? (
        <div role="alert" className="flex flex-col items-start gap-3 rounded-lg border p-6">
          <p className="font-medium">Your documents could not be loaded.</p>
          <Button variant="outline" size="sm" onClick={() => void documents.refetch()}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            <Stat label="Documents">
              {data ? (
                <p className="text-2xl font-semibold" data-testid="document-count">
                  {data.total}
                </p>
              ) : (
                <Skeleton className="h-8 w-12" />
              )}
            </Stat>
            <Stat label="Storage used">
              {data ? (
                <>
                  <p className="text-2xl font-semibold">
                    {formatBytes(data.storage.usedBytes)}
                    <span className="text-muted-foreground text-sm font-normal">
                      {" "}
                      of {formatBytes(data.storage.quotaBytes)}
                    </span>
                  </p>
                  <Progress
                    value={data.storage.usedBytes / data.storage.quotaBytes}
                    label="Storage used"
                  />
                </>
              ) : (
                <Skeleton className="h-8 w-32" />
              )}
            </Stat>
          </div>

          <section className="flex flex-col gap-3" aria-labelledby="recent-heading">
            <div className="flex items-center justify-between">
              <h2 id="recent-heading" className="text-lg font-semibold">
                Recent documents
              </h2>
              {data && data.total > 0 && (
                <Link
                  href="/documents"
                  className="text-muted-foreground hover:text-foreground text-sm"
                >
                  View all
                </Link>
              )}
            </div>
            {!data ? (
              <Skeleton className="h-40 w-full" />
            ) : data.items.length === 0 ? (
              <div className="flex flex-col items-center gap-2 rounded-lg border p-10 text-center">
                <FileText className="text-muted-foreground size-8" aria-hidden />
                <p className="font-medium">No documents yet</p>
                <p className="text-muted-foreground text-sm">Upload a PDF to get started.</p>
              </div>
            ) : (
              <ul className="divide-y rounded-lg border">
                {data.items.map((doc) => (
                  <li key={doc.id}>
                    <Link
                      href={`/documents/${doc.id}`}
                      className="hover:bg-accent/50 flex items-center gap-3 px-4 py-3"
                    >
                      <FileText className="text-muted-foreground size-5 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate font-medium">{doc.filename}</span>
                      <StatusBadge status={doc.status} needsReindex={doc.needsReindex} />
                      <span className="text-muted-foreground hidden text-sm sm:inline">
                        {formatDate(doc.createdAt)}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
