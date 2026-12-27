"use client";

import type { DocumentDto } from "@pdf-chat/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { RotateCw } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { documentKey, documentsKey, retryDocument } from "./documents-api";

/**
 * Sends a failed document back to the queue. Disabled while the request is
 * in flight; the server also treats a repeat as a no-op, so a double click
 * queues one run.
 */
export function RetryButton({
  document: doc,
  size = "sm",
}: {
  document: DocumentDto;
  size?: "sm" | "default";
}) {
  const queryClient = useQueryClient();
  const retry = useMutation({
    mutationFn: () => retryDocument(doc.id),
    onSuccess: ({ document }) => {
      queryClient.setQueryData(documentKey(doc.id), { document });
      void queryClient.invalidateQueries({ queryKey: documentsKey });
      toast.success(`“${doc.filename}” is queued again`);
    },
    onError: (error) => toast.error(`Could not retry “${doc.filename}”. ${error.message}`),
  });
  return (
    <Button
      variant="outline"
      size={size}
      disabled={retry.isPending}
      onClick={(event) => {
        // Inside a list row link: retry without opening the document.
        event.preventDefault();
        event.stopPropagation();
        retry.mutate();
      }}
    >
      <RotateCw aria-hidden className={retry.isPending ? "animate-spin" : undefined} />
      {retry.isPending ? "Retrying…" : "Retry"}
    </Button>
  );
}
