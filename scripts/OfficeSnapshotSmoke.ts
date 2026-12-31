import { execFile } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { build } from "esbuild";

// Exercise the real isolated capture renderer in its own Electron process.
// The desktop build does not ship the test fixtures or the probe entry point.
export async function runOfficeSnapshotSmoke(root: string) {
  const base = join(root, ".runtime");
  await mkdir(base, { recursive: true });
  const temp = await mkdtemp(join(base, "OfficeSnapshot"));
  try {
    const outfile = join(temp, "Snapshot.mjs");
    await build({
      entryPoints: [join(root, "scripts/OfficeSnapshotProbe.ts")],
      platform: "node",
      format: "esm",
      bundle: true,
      target: "node24",
      outfile,
      external: [
        "electron",
        "jszip",
        "exceljs",
        "docx",
        "pdfjs-dist",
        "@xmldom/xmldom",
        "@napi-rs/canvas",
        "pdf-lib",
        "mammoth",
        "zod",
        "zip-stream",
      ],
    });
    const electron = createRequire(import.meta.url)("electron") as string;
    const { stdout } = await promisify(execFile)(
      electron,
      [outfile, "--user-data-dir=" + join(temp, "Profile")],
      {
        cwd: root,
        timeout: 45000,
        env: { ...process.env, VELOOM_HEADLESS: "1", VELOOM_SMOKE_TEST: "1" },
      }
    );
    const line = stdout.split("\n").find((line) => line.startsWith("OFFICE_SNAPSHOT_OK"));
    if (!line) throw new Error("Missing snapshot probe result");
    console.log(line);
  } finally {
    await moveToSystemTrash(temp);
  }
}
