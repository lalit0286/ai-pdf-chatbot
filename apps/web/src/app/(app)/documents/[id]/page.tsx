import type { Metadata } from "next";
import { DocumentDetails } from "@/features/documents/document-details";

export const metadata: Metadata = { title: "Document · PDF Chat" };

export default async function Page({ params }: PageProps<"/documents/[id]">) {
  const { id } = await params;
  return <DocumentDetails id={id} />;
}
