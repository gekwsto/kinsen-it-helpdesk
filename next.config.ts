import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
  outputFileTracingRoot: path.join(__dirname),
  images: {
    domains: ["lh3.googleusercontent.com", "avatars.githubusercontent.com"],
  },
  // pdf.js is used server-side for Knowledge Base text extraction; keep it out of the server bundle.
  serverExternalPackages: ["pdfjs-dist"],
  experimental: {
    // Middleware (middleware.ts) buffers request bodies; Next's default cap is 10MB and
    // silently truncates anything larger. Knowledge Base ZIP imports are larger (the
    // initial archive is ~28MB), so allow up to 100MB here. The import route enforces
    // its own limits (MAX_IMPORT_ARCHIVE_BYTES + zip-reader limits) and authorization.
    middlewareClientMaxBodySize: "100mb",
    serverActions: {
      bodySizeLimit: "10mb",
    },
  },
};

export default nextConfig;
