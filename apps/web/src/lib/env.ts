import { z } from "zod";

/** Public configuration only: these values are visible to anyone using the site. */
const envSchema = z.object({
  NEXT_PUBLIC_API_URL: z.url({ protocol: /^https?$/ }).default("http://localhost:4000"),
});

export const env = envSchema.parse({
  // Next.js replaces this exact expression at build time, so it cannot be read dynamically.
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
});
