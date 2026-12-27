import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The shared package exports TypeScript source rather than a build.
  transpilePackages: ["@pdf-chat/shared"],
  poweredByHeader: false,
};

export default nextConfig;
