import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const uiRoot = dirname(fileURLToPath(import.meta.url));

function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replaceAll("\\", "/");
  if (!normalized.includes("/node_modules/")) return undefined;
  if (normalized.includes("/node_modules/pdfjs-dist/")) return "vendor-pdf";
  if (normalized.includes("/node_modules/@xterm/")) return "vendor-terminal";
  if (normalized.includes("/node_modules/@xyflow/")) {
    return "vendor-flow";
  }
  if (normalized.includes("/node_modules/lucide-react/")) return "vendor-icons";
  if (normalized.includes("/node_modules/zod/")) return "vendor-validation";
  if (normalized.includes("/node_modules/@radix-ui/")) return "vendor-radix";
  if (
    normalized.includes("/node_modules/diff/") ||
    normalized.includes("/node_modules/mdast-util-") ||
    normalized.includes("/node_modules/micromark-")
  ) {
    return "vendor-markdown";
  }
  if (
    normalized.includes("/node_modules/react/") ||
    normalized.includes("/node_modules/react-dom/") ||
    normalized.includes("/node_modules/scheduler/")
  ) {
    return "vendor-react";
  }
  return undefined;
}

export default defineConfig({
  root: uiRoot,
  base: "./",
  plugins: [react()],
  build: {
    outDir: resolve(uiRoot, "../../dist/ui"),
    emptyOutDir: true,
    target: "es2023",
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
  },
  server: {
    port: 5179,
    strictPort: true,
  },
});
