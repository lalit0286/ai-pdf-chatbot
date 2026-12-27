import { GeistMono } from "geist/font/mono";
import { GeistSans } from "geist/font/sans";
import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Providers } from "@/components/providers";
import "./globals.css";

export const metadata: Metadata = {
  title: "PDF Chat",
  description: "Ask questions about your PDFs and see the passages behind every answer.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // next-themes sets the class before React hydrates, hence suppressHydrationWarning.
    <html
      lang="en"
      className={`${GeistSans.variable} ${GeistMono.variable}`}
      suppressHydrationWarning
    >
      <body className="min-h-dvh font-sans antialiased">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
