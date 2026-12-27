import type { DocumentStatus } from "@pdf-chat/shared";
import { cn } from "@/lib/utils";
import { statusLabel } from "./format";

const TONES: Record<DocumentStatus, string> = {
  PENDING: "bg-secondary text-secondary-foreground",
  PROCESSING: "bg-highlight text-highlight-foreground",
  READY: "bg-success/15 text-success",
  FAILED: "bg-destructive/15 text-destructive",
};

export function StatusBadge({ status }: { status: DocumentStatus }) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap",
        TONES[status],
      )}
    >
      {statusLabel(status)}
    </span>
  );
}
