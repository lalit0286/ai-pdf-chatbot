import type { Metadata } from "next";
import { DocumentDetails } from "@/features/documents/document-details";

export const metadata: Metadata = { title: "Document · PDF Chat" };

/** ?page=N, as a search result links: a positive whole number, or nothing. */
function pageParam(value: string | string[] | undefined): number | undefined {
  const page = typeof value === "string" && /^\d{1,6}$/.test(value) ? Number(value) : NaN;
  return page >= 1 ? page : undefined;
}

export default async function Page({ params, searchParams }: PageProps<"/documents/[id]">) {
  const { id } = await params;
  const { page } = await searchParams;
  return <DocumentDetails id={id} page={pageParam(page)} />;
}
