import type { Metadata } from "next";
import { Suspense } from "react";
import { DocumentsPage } from "@/features/documents/documents-page";

export const metadata: Metadata = { title: "Documents · PDF Chat" };

export default function Page() {
  // DocumentsPage reads the URL's query string, which needs a Suspense boundary.
  return (
    <Suspense>
      <DocumentsPage />
    </Suspense>
  );
}
