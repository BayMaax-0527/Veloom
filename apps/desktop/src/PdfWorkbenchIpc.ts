import type { PdfWorkbenchEditInput } from "@veloom/shared";
import { capturePreEditSnapshot } from "./FileSnapshotStore.js";
import { markAppWritten, type MainRuntime } from "./MainRuntime.js";
import { resolveAuthorizedOfficePath } from "./OfficeDocumentPaths.js";
import { editPdfFromUi, inspectPdfDocument } from "./PdfWorkbenchOps.js";

export function registerPdfWorkbenchIpc(
  rt: MainRuntime,
  handle: ReturnType<typeof import("./SecureIpc.js").createScopedIpcRegistrar>,
  assertInside: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>
): void {
  handle("veloom:files:inspectPdf", async (_e, filePath: string, projectRoot: string) => {
    const safeFile = await assertInside(filePath, projectRoot);
    return inspectPdfDocument(safeFile);
  });

  handle("veloom:files:editPdf", async (_e, input: PdfWorkbenchEditInput) => {
    const safeRoot = await assertInside(input.projectRoot, input.projectRoot);
    const safeSource = await assertInside(input.filePath, safeRoot);
    const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
    const authorizedPaths = new Set<string>([...rt.authorizedChatLocalPaths, ...rt.selectedExternalPaths]);
    return editPdfFromUi(input, {
      safeSourcePath: safeSource,
      safeProjectRoot: safeRoot,
      resolveOutputPath: (relPath) => assertInside(relPath, safeRoot, true),
      resolveMergeSourcePath: async (rawPath) => {
        const resolved = await resolveAuthorizedOfficePath({
          projectRoot: safeRoot,
          rawPath,
          mode: "read",
          authorizedLocalPaths: authorizedPaths,
          protectedFilePatterns: policy?.protectedFilePatterns,
        });
        return resolved.path;
      },
      onBeforeWrite: async (targetPath) => {
        await capturePreEditSnapshot(rt.dataDir, targetPath).catch(() => {});
      },
      onSaved: (savedPath) => {
        markAppWritten(rt, savedPath);
      },
    });
  });
}
