import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The shared package exports TypeScript source rather than a build.
  transpilePackages: ["@pdf-chat/shared"],
  poweredByHeader: false,
  // The browser tests build into their own directory (see playwright.config.ts),
  // so they never overwrite the regular build or disturb a running dev server.
  distDir: process.env.NEXT_DIST_DIR ?? ".next",
};

export default nextConfig;
