/**
 * Builds the two-player browser harness: `npx vite build -c tools/browser-harness/vite.config.ts`.
 * Output goes to dist-harness/ (not part of the deployed game).
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  root: fileURLToPath(new URL("../..", import.meta.url)),
  build: {
    target: "es2022",
    outDir: fileURLToPath(new URL("../../dist-harness", import.meta.url)),
    emptyOutDir: true,
    rollupOptions: { input: { harness: fileURLToPath(new URL("./harness.html", import.meta.url)) } },
  },
});
