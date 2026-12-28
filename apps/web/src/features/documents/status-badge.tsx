import { NEEDS_REINDEX_LABEL, type DocumentStatus } from "@pdf-chat/shared";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { cn } from "@/lib/utils";
import { isInProgress } from "./documents-api";
import { statusLabel } from "./format";

// Marker yellow stays reserved for cited passages (see globals.css).
const TONES: Record<DocumentStatus, string> = {
  PENDING: "bg-secondary text-muted-foreground",
  PROCESSING: "bg-secondary text-secondary-foreground",
  // Chunks saved, waiting to be embedded (or for a provider to be set up):
  // an outline, not "success" green.
  EXTRACTED: "border border-border text-foreground",
  EMBEDDING: "bg-secondary text-secondary-foreground",
  READY: "bg-success/15 text-success",
  FAILED: "bg-destructive/15 text-destructive",
};

const BADGE =
  "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap";

/**
 * The document's status and, for a READY document embedded with another
 * model than the configured one, a "Needs reindexing" badge next to it.
 */
export function StatusBadge({
  status,
  needsReindex = false,
}: {
  status: DocumentStatus;
  needsReindex?: boolean;
}) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1">
      <span data-status={status} className={cn(BADGE, TONES[status])}>
        {isInProgress(status) && (
          <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
        )}
        {statusLabel(status)}
      </span>
      {needsReindex && (
        <span
          data-testid="needs-reindex"
          className={cn(BADGE, "border-destructive/40 text-destructive border")}
          title="Embedded with a different model than the one configured now. It will not be searched until it is reindexed."
        >
          <RefreshCw className="size-3" aria-hidden />
          {NEEDS_REINDEX_LABEL}
        </span>
      )}
    </span>
  );
}
