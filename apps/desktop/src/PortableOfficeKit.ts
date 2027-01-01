import { mkdir, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { moveToSystemTrash } from "@veloom/shared/SafeTrash.js";
import { writeFileAtomically } from "@veloom/shared/StateFiles.js";
import { PORTABLE_PYTHON_VERSION, type PortableRuntimePaths } from "./PortableRuntimeManifest.js";

// Keep the public module name stable across venv upgrades. The implementation
// lives beside the desktop entry point, also when loaded from the packaged app.
const officeKit = `"""Native Office helpers. See help(function) for inputs and results."""
from VeloomOffice.Formula import write_dual_formula, finalize_xlsx_dual_cache
from VeloomOffice.Anatomy import inspect_xlsx_anatomy
from VeloomOffice.Audit import audit_xlsx_completeness
from VeloomOffice.Bands import expand_dynamic_band
from VeloomOffice.Pivot import swap_pivot_or_dashboard_source
from VeloomOffice.Presentation import (
    inspect_pptx_reference, apply_pptx_timing_preset, replace_pptx_chart, paginate_pptx_text,
)
from VeloomOffice.Word import inspect_docx_reference, update_docx_content, audit_docx_content, set_docx_pagination
`;

const sources = new URL("./VeloomOffice/", import.meta.url);
async function syncModule(target: string, source: string) {
  if ((await readFile(target, "utf8").catch(() => null)) !== source)
    await writeFileAtomically(target, source);
}

export async function syncPortableOfficeKit(
  paths: PortableRuntimePaths,
  platform: NodeJS.Platform = process.platform
) {
  const lib = platform === "win32" ? "Lib" : join("lib", "python" + PORTABLE_PYTHON_VERSION);
  const site = join(paths.venvDir, lib, "site-packages");
  const modules = join(site, "VeloomOffice");
  await mkdir(modules, { recursive: true });
  const sourceNames = (await readdir(sources)).filter((name) => name.endsWith(".py"));
  const expectedPy = new Set<string>([...sourceNames, "__init__.py"]);
  const expectedStems = new Set<string>(Array.from(expectedPy, (name) => basename(name, ".py")));
  await Promise.all(
    sourceNames.map(async (name) => {
      await syncModule(join(modules, name), await readFile(new URL(name, sources), "utf8"));
    })
  );
  await syncModule(join(modules, "__init__.py"), '"""Workbook and document implementation modules."""\n');
  await syncModule(join(site, "veloom_office_kit.py"), officeKit);

  const existingEntries = await readdir(modules, { withFileTypes: true }).catch(() => []);
  for (const entry of existingEntries) {
    if (!entry.isFile()) continue;
    if ((entry.name.endsWith(".py") || entry.name.endsWith(".pyc")) && !expectedPy.has(entry.name)) {
      await moveToSystemTrash(join(modules, entry.name)).catch(() => {});
    }
  }
  const pycacheDir = join(modules, "__pycache__");
  const pycacheEntries = await readdir(pycacheDir, { withFileTypes: true }).catch(() => []);
  for (const entry of pycacheEntries) {
    if (!entry.isFile() || !entry.name.endsWith(".pyc")) continue;
    const stem = entry.name.split(".")[0] ?? "";
    if (!expectedStems.has(stem)) {
      await moveToSystemTrash(join(pycacheDir, entry.name)).catch(() => {});
    }
  }
}
