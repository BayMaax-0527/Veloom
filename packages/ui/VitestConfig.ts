import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const uiRoot = dirname(fileURLToPath(import.meta.url));
const sharedSrcRoot = resolve(uiRoot, "../shared/src");

export default defineConfig({
  root: uiRoot,
  plugins: [react()],
  resolve: {
    alias: [
      {
        find: /^@veloom\/shared\/(.+?)(?:\.js)?$/,
        replacement: `${sharedSrcRoot}/$1.ts`,
      },
      {
        find: "@veloom/shared",
        replacement: resolve(sharedSrcRoot, "Types.ts"),
      },
    ],
  },
  test: {
    environment: "happy-dom",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    css: {
      modules: {
        classNameStrategy: "non-scoped",
      },
    },
  },
});
