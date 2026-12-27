import type { DocumentStatus } from "@pdf-chat/shared";
import { LoaderCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import { isInProgress } from "./documents-api";
import { statusLabel } from "./format";

// Marker yellow stays reserved for cited passages (see globals.css).
const TONES: Record<DocumentStatus, string> = {
  PENDING: "bg-secondary text-muted-foreground",
  PROCESSING: "bg-secondary text-secondary-foreground",
  // Done for now, but not yet searchable: an outline, not "success" green.
  EXTRACTED: "border border-border text-foreground",
  READY: "bg-success/15 text-success",
  FAILED: "bg-destructive/15 text-destructive",
};

export function StatusBadge({ status }: { status: DocumentStatus }) {
  return (
    <span
      data-status={status}
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap",
        TONES[status],
      )}
    >
      {isInProgress(status) && (
        <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden />
      )}
      {statusLabel(status)}
    </span>
  );
}
