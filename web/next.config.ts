import type { NextConfig } from "next";

// Two exports come out of this directory, and they are addressed differently on purpose.
//
// The demo/test export is what the loopback relay serves at `/next-workspace/`: every URL on the page, assets included,
// sits under one `basePath`. A packaged export is not a route on this origin at all. It is the body of a signed workspace
// artifact, so its assets are addressed by the commit they were built from (`/workspace-next/<revision>/...`) and the
// page carries no `/next-workspace/` reference that would resolve against whatever UI happens to be deployed.
const basePath = "/next-workspace";
const ASSET_NAMESPACE = "/workspace-next";
const REVISION = /^[0-9a-f]{40}$/;

// `NEXT_WORKSPACE_REVISION` is the switch, and it is set by the artifact build (`NEXT_WORKSPACE_REVISION=<sha> npm
// --prefix web run build`). It doubles as the build ID: what a page reports about itself is then the revision it came
// from, not a constant two different builds could share.
const revision = process.env.NEXT_WORKSPACE_REVISION === "" ? undefined : process.env.NEXT_WORKSPACE_REVISION;
if (revision !== undefined && !REVISION.test(revision)) {
  throw new Error(
    `NEXT_WORKSPACE_REVISION must be a full 40-character hex commit SHA, not ${JSON.stringify(revision)}.`
  );
}
const packaged = revision !== undefined;

const nextConfig: NextConfig = {
  // A static export, not a Next.js server: `next build` writes `out/` and nothing listens on a port.
  output: "export",
  // A packaged page is not served from `/next-workspace/`, and a basePath would leak that prefix into the artifact, where
  // `scripts/check-static-export.mjs` and the artifact tool both refuse it.
  basePath: packaged ? undefined : basePath,
  // Next writes `${assetPrefix}/_next/static/...` into the HTML and into the runtime's public path, so the emitted page
  // fetches its own chunks from the revision namespace with nothing rewritten after the build.
  assetPrefix: packaged ? `${ASSET_NAMESPACE}/${revision}` : undefined,
  // `trailingSlash` keeps the demo export's directory shape (`out/index.html`) addressable at `/next-workspace/`.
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
  // A constant demo build ID keeps two builds of the same source byte-identical (the default is random per build); the
  // packaged build uses the revision so the two cannot be mistaken for one another.
  generateBuildId: async () => revision ?? "next-workspace",
};

export default nextConfig;
