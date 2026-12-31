// apps/client/vite.config.ts -- the app builds to dist/: index.html (the SPA shell
// every route is served), hashed files under /assets/, and what serves them: the Pages
// worker (pages/_worker.ts, its types taken out) with its header rules (pages/_headers).
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

import { pickBrand, type Brand } from "./brands/pick.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
// WHO this replica is lives in ../../replica.json (one file a fork edits).
const replica = JSON.parse(
  fs.readFileSync(path.join(here, "..", "..", "replica.json"), "utf8"),
);
// ...and so does how it looks: `brand.id` names a folder of brands/ (name, theme, icons, fonts).
const pack = pickBrand(path.join(here, "brands"), replica.brand?.id);

const escapeHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

/** The brand in the page's head and in the web manifest: one source, brands/<id>/brand.json. */
function brandPlugin({ name, description, themeColor }: Brand): Plugin {
  const manifest = JSON.stringify(
    {
      name,
      short_name: name,
      description,
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: themeColor.dark,
      theme_color: themeColor.dark,
      icons: [
        {
          src: "/icon.png",
          sizes: "1024x1024",
          type: "image/png",
          purpose: "any",
        },
        { src: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
      ],
    },
    null,
    2,
  );
  const fill: Record<string, string> = {
    APP_NAME: name,
    APP_DESCRIPTION: description,
    THEME_DARK: themeColor.dark,
    THEME_LIGHT: themeColor.light,
  };
  return {
    name: "brand",
    transformIndexHtml: (html) =>
      html.replace(/%([A-Z_]+)%/g, (all, key: string) =>
        key in fill ? escapeHtml(fill[key] as string) : all,
      ),
    configureServer(server) {
      server.middlewares.use("/manifest.webmanifest", (_req, res) => {
        res.setHeader("content-type", "application/manifest+json");
        res.end(manifest);
      });
    },
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "manifest.webmanifest",
        source: manifest,
      });
      // Served from / under one name for good: a browser finds a new version of it by its address.
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: fs.readFileSync(path.join(here, "src", "sw.js"), "utf8"),
      });
    },
  };
}

/** What stands in front of the app, beside it in dist/. */
const workerPlugin: Plugin = {
  name: "worker",
  generateBundle() {
    const page = (file: string) =>
      fs.readFileSync(path.join(here, "pages", file), "utf8");
    this.emitFile({
      type: "asset",
      fileName: "_worker.js",
      source: stripTypeScriptTypes(page("_worker.ts")),
    });
    this.emitFile({
      type: "asset",
      fileName: "_headers",
      source: page("_headers"),
    });
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), brandPlugin(pack.brand), workerPlugin],
  // The icons and fonts of the brand: served from /, as the manifest and the page name them.
  publicDir: path.join(pack.dir, "public"),
  define: { __DOCS_URL__: JSON.stringify(replica.docsUrl) },
  resolve: {
    alias: { "@": path.join(here, "src"), "@brand": pack.dir },
    // The shared kit (@clankerlabs/common, linked from outside this folder) imports these as bare
    // names: resolve every one from THIS install, so the app holds one copy of each (one React).
    dedupe: [
      "react",
      "react-dom",
      "radix-ui",
      "vaul",
      "sonner",
      "lucide-react",
      "clsx",
      "tailwind-merge",
      "class-variance-authority",
    ],
  },
  build: {
    outDir: "dist",
    assetsDir: "assets",
    sourcemap: false,
    chunkSizeWarningLimit: 900,
  },
  server: { port: 8081 },
});
