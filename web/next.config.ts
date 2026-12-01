import type { NextConfig } from "next";

// The export is served by the relay under this prefix, so every asset URL and the page itself carry it.
// `trailingSlash` keeps the exported directory shape (`out/index.html`) addressable at `/next-workspace/`.
const basePath = "/next-workspace";

const nextConfig: NextConfig = {
  // A static export, not a Next.js server: `next build` writes `out/` and nothing listens on a port.
  output: "export",
  basePath,
  trailingSlash: true,
  // No Next image optimizer exists in a static export, and the workspace has no remote images.
  images: { unoptimized: true },
  reactStrictMode: true,
  // Keep the build's own diagnostics; a type error fails `npm run build` rather than being hidden.
  typescript: { ignoreBuildErrors: false },
  poweredByHeader: false,
  // web/ has its own lockfile while the repository keeps one at the root, so name this directory as the build root
  // instead of letting Next infer (and warn about) the outermost lockfile.
  turbopack: { root: import.meta.dirname },
  // A constant build ID keeps two builds of the same source byte-identical; the default is random per build.
  generateBuildId: async () => "next-workspace",
};

export default nextConfig;
