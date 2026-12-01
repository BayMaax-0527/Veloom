import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: uiRoot,
  base: "./",
  plugins: [react()],
  build: {
    outDir: resolve(uiRoot, "../../dist/ui"),
    emptyOutDir: true,
    target: "es2023",
  },
  server: {
    port: 5179,
    strictPort: true,
  },
});
