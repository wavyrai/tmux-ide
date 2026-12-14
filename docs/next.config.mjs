import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();
const docsDir = dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  transpilePackages: ["geist"],
  // Dev-only: extra hostnames (comma-separated) allowed to load dev assets,
  // e.g. when the dev server is proxied over a private network.
  allowedDevOrigins: process.env.DOCS_ALLOWED_DEV_ORIGINS?.split(",").filter(Boolean),
  turbopack: {
    root: resolve(docsDir, ".."),
  },
  async redirects() {
    return [{ source: "/", destination: "/docs", permanent: false }];
  },
  async rewrites() {
    return [
      { source: "/docs.mdx", destination: "/llms.mdx/docs" },
      { source: "/docs/:path*.mdx", destination: "/llms.mdx/docs/:path*" },
      { source: "/docs/:path*.md", destination: "/llms.mdx/docs/:path*" },
    ];
  },
};

export default withMDX(config);
