import type { Metadata } from "next";
import { Suspense } from "react";
import { SearchPage } from "@/features/search/search-page";

export const metadata: Metadata = { title: "Search · PDF Chat" };

export default function Page() {
  // SearchPage reads the URL's query string, which needs a Suspense boundary.
  return (
    <Suspense>
      <SearchPage />
    </Suspense>
  );
}
