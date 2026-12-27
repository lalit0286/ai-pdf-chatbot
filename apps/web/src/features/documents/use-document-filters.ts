"use client";

import { documentStatusSchema, type DocumentStatus } from "@pdf-chat/shared";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useCallback } from "react";

export interface DocumentFilters {
  page: number;
  q: string;
  status: DocumentStatus | undefined;
}

/** Search, status and page, kept in the URL so reload, back and links keep them. */
export function useDocumentFilters() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  const page = Number(params.get("page"));
  const status = documentStatusSchema.safeParse(params.get("status"));
  const filters: DocumentFilters = {
    page: Number.isInteger(page) && page >= 1 && page <= 10_000 ? page : 1,
    q: (params.get("q") ?? "").trim().slice(0, 200),
    status: status.success ? status.data : undefined,
  };

  const setFilters = useCallback(
    (changes: Partial<DocumentFilters>) => {
      const next = new URLSearchParams(params);
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined || value === "" || (key === "page" && value === 1))
          next.delete(key);
        else next.set(key, String(value));
      }
      const query = next.toString();
      router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
    },
    [params, pathname, router],
  );

  return { filters, setFilters };
}
