import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // identity.ts imports ./identity.dev.js (TS ESM style); map .js → .ts for webpack.
  webpack: (config) => {
    config.resolve.extensionAlias = {
      ...(config.resolve.extensionAlias ?? {}),
      ".js": [".ts", ".tsx", ".js"],
    };
    return config;
  },
};

export default nextConfig;
