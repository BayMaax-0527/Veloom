import type {
  ExportMarkdownTableXlsxInput,
  ExportMarkdownTableXlsxResult,
  MergeFilesToPdfInput,
  PackCleanZipInput,
} from "@veloom/shared";
import { exportMarkdownTableXlsx } from "./ChatTableExportXlsx.js";
import type { MainRuntime } from "./MainRuntime.js";
import { markAppWritten } from "./MainRuntimeWorkspace.js";
import { mergeWorkspaceFilesToPdf, packWorkspaceCleanZip } from "./WorkspaceBatchPackOps.js";
import { extractWorkspaceZipToSubfolder, inspectWorkspaceZip } from "./WorkspaceZipPreview.js";

export function registerOfficeFormatsIpc(
  rt: MainRuntime,
  handle: ReturnType<typeof import("./SecureIpc.js").createScopedIpcRegistrar>,
  assertInside: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>
): void {
  handle(
    "veloom:files:exportMarkdownTableXlsx",
    async (_e, input: ExportMarkdownTableXlsxInput): Promise<ExportMarkdownTableXlsxResult> => {
      if (input.projectRoot) {
        const safeRoot = await assertInside(input.projectRoot, input.projectRoot);
        return exportMarkdownTableXlsx(rt, { ...input, projectRoot: safeRoot });
      }
      return exportMarkdownTableXlsx(rt, input);
    }
  );

  handle("veloom:files:inspectZipEntries", async (_e, filePath: string, projectRoot: string) => {
    const safeFile = await assertInside(filePath, projectRoot);
    return inspectWorkspaceZip(safeFile);
  });

  handle("veloom:files:extractZipToSubfolder", async (_e, filePath: string, projectRoot: string) => {
    const safeRoot = await assertInside(projectRoot, projectRoot);
    const safeFile = await assertInside(filePath, safeRoot);
    const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
    const res = await extractWorkspaceZipToSubfolder(safeFile, safeRoot, {
      dataDir: rt.dataDir,
      allowedDataSubdirs: rt.db.listProjects().map((p) => p.path),
      protectedFilePatterns: policy?.protectedFilePatterns,
      assertInside,
    });
    if (res.ok && res.targetDir) {
      markAppWritten(rt, res.targetDir);
    }
    return res;
  });

  handle("veloom:files:mergeFilesToPdf", async (_e, input: MergeFilesToPdfInput) => {
    try {
      const safeRoot = await assertInside(input.projectRoot, input.projectRoot);
      const safeFilePaths = await Promise.all(input.filePaths.map((p) => assertInside(p, safeRoot)));
      const safeTargetDir = input.targetDir ? await assertInside(input.targetDir, safeRoot) : undefined;
      const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
      return await mergeWorkspaceFilesToPdf(
        {
          projectRoot: safeRoot,
          filePaths: safeFilePaths,
          outputFileName: input.outputFileName,
          targetDir: safeTargetDir,
        },
        {
          dataDir: rt.dataDir,
          allowedDataSubdirs: rt.db.listProjects().map((p) => p.path),
          protectedFilePatterns: policy?.protectedFilePatterns,
          originHooks: {
            recordOrigin: async (digest) => {
              await rt.loomCore?.recordExportOrigin?.(digest).catch(() => {});
            },
          },
          onFileWritten: (absPath) => {
            markAppWritten(rt, absPath);
            rt.loomCore?.workspaceSaved?.(absPath);
          },
        }
      );
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  handle("veloom:files:packCleanZip", async (_e, input: PackCleanZipInput) => {
    try {
      const safeRoot = await assertInside(input.projectRoot, input.projectRoot);
      const safeTargetDir = input.targetDir ? await assertInside(input.targetDir, safeRoot) : undefined;
      const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
      return await packWorkspaceCleanZip(
        {
          projectRoot: safeRoot,
          paths: input.paths,
          outputFileName: input.outputFileName,
          targetDir: safeTargetDir,
        },
        {
          dataDir: rt.dataDir,
          allowedDataSubdirs: rt.db.listProjects().map((p) => p.path),
          protectedFilePatterns: policy?.protectedFilePatterns,
          originHooks: {
            recordOrigin: async (digest) => {
              await rt.loomCore?.recordExportOrigin?.(digest).catch(() => {});
            },
          },
          onFileWritten: (absPath) => {
            markAppWritten(rt, absPath);
            rt.loomCore?.workspaceSaved?.(absPath);
          },
        }
      );
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}
