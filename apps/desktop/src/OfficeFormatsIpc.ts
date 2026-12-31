import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, extname, join, relative, sep } from "node:path";
import type {
  DocumentCompareRequest,
  EmlPreviewData,
  ExportMarkdownTableXlsxInput,
  ExportMarkdownTableXlsxResult,
  MergeFilesToPdfInput,
  PackCleanZipInput,
  SaveEmlAttachmentResult,
} from "@veloom/shared";
import { withPathWriteLock } from "@veloom/shared/DirectoryWriteLock.js";
import { parseEmlFile, sanitizeEmlAttachmentFileName } from "@veloom/shared/EmlDocumentReader.js";
import { isProtectedSensitiveFile } from "@veloom/shared/SecurityRules.js";
import { trashBackupPath } from "./BackupTrash.js";
import { exportMarkdownTableXlsx } from "./ChatTableExportXlsx.js";
import { compareWorkspaceDocuments } from "./DocumentCompareEngine.js";
import type { MainRuntime } from "./MainRuntime.js";
import { markAppWritten } from "./MainRuntimeWorkspace.js";
import { isBlockedSensitiveHostPath } from "./SecurityRules.js";
import { mergeWorkspaceFilesToPdf, packWorkspaceCleanZip } from "./WorkspaceBatchPackOps.js";
import { extractWorkspaceZipToSubfolder, inspectWorkspaceZip } from "./WorkspaceZipPreview.js";

const EXCLUSIVE_CREATE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

export interface SaveEmlAttachmentOptions {
  dataDir?: string | null;
  allowedDataSubdirs?: string[];
  protectedFilePatterns?: string[];
  assertInside?: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>;
  onFileWritten?: (absPath: string) => void;
}

export async function readWorkspaceEmlPreview(filePath: string): Promise<EmlPreviewData> {
  const parsed = await parseEmlFile(filePath);
  return parsed.preview;
}

/**
 * Extracts a single attachment from a workspace `.eml` file into a non-overwriting sibling file
 * inside the same workspace directory, enforcing sensitive-file and path-containment guards.
 */
export async function saveWorkspaceEmlAttachment(
  filePath: string,
  projectRoot: string,
  attachmentIndex: number,
  options?: SaveEmlAttachmentOptions
): Promise<SaveEmlAttachmentResult> {
  try {
    if (!Number.isInteger(attachmentIndex) || attachmentIndex < 0) {
      return { ok: false, error: "附件索引无效" };
    }
    const parsed = await parseEmlFile(filePath);
    const attachment = parsed.attachments[attachmentIndex];
    if (!attachment) {
      return { ok: false, error: `未找到序号为 ${attachmentIndex} 的邮件附件` };
    }

    const safeName = sanitizeEmlAttachmentFileName(attachment.fileName, attachmentIndex);
    const sensitiveName = isProtectedSensitiveFile(safeName, options?.protectedFilePatterns);
    if (sensitiveName.protected) {
      return {
        ok: false,
        error: `安全拦截：拒绝将受保护敏感文件名「${safeName}」保存到工作区（命中规则：${sensitiveName.matchedRule}）`,
      };
    }

    const ext = extname(safeName);
    const stem = ext ? safeName.slice(0, -ext.length) : safeName;
    const targetDir = dirname(filePath);

    return await withPathWriteLock(targetDir, async () => {
      for (let seq = 1; seq <= 256; seq++) {
        const candidateName = seq === 1 ? safeName : `${stem} (${seq})${ext}`;
        const candidatePath = join(targetDir, candidateName);
        const safeDest = options?.assertInside
          ? await options.assertInside(candidatePath, projectRoot, true)
          : candidatePath;

        const sensitiveDest = isProtectedSensitiveFile(safeDest, options?.protectedFilePatterns);
        if (sensitiveDest.protected) {
          return {
            ok: false,
            error: `安全拦截：目标文件命中敏感保护规则（${sensitiveDest.matchedRule}）`,
          };
        }
        const blocked = isBlockedSensitiveHostPath({
          realTargetPath: safeDest,
          dataDir: options?.dataDir,
          allowedDataSubdirs: options?.allowedDataSubdirs ?? [projectRoot],
          protectedFilePatterns: options?.protectedFilePatterns,
        });
        if (blocked.blocked) {
          return { ok: false, error: `安全拦截：无法写入受保护路径（${blocked.reason}）` };
        }

        let handle: Awaited<ReturnType<typeof open>> | null = null;
        try {
          handle = await open(safeDest, EXCLUSIVE_CREATE_FLAGS, 0o600);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "EEXIST") continue;
          throw err;
        }
        try {
          await handle.writeFile(attachment.bytes);
          await handle.sync();
        } catch (writeErr) {
          await handle.close().catch(() => {});
          handle = null;
          await trashBackupPath(safeDest).catch(() => {});
          throw writeErr;
        }
        await handle.close();
        options?.onFileWritten?.(safeDest);
        return {
          ok: true,
          savedPath: safeDest,
          relativePath: relative(projectRoot, safeDest).replaceAll(sep, "/"),
        };
      }
      return { ok: false, error: "同名附件数量过多，请先整理当前目录后再试" };
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function registerOfficeFormatsIpc(
  rt: MainRuntime,
  handle: ReturnType<typeof import("./SecureIpc.js").createScopedIpcRegistrar>,
  assertInside: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>
): void {
  handle(
    "veloom:files:exportMarkdownTableXlsx",
    (_e, input: ExportMarkdownTableXlsxInput): Promise<ExportMarkdownTableXlsxResult> =>
      exportMarkdownTableXlsx(rt, input)
  );

  handle("veloom:files:inspectZipEntries", async (_e, filePath: string, projectRoot: string) => {
    const safeFile = await assertInside(filePath, projectRoot);
    return inspectWorkspaceZip(safeFile);
  });

  handle("veloom:files:extractZipToSubfolder", async (_e, filePath: string, projectRoot: string) => {
    const safeRoot = await assertInside(projectRoot, projectRoot);
    const safeFile = await assertInside(filePath, safeRoot);
    const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
    return extractWorkspaceZipToSubfolder(safeFile, safeRoot, {
      dataDir: rt.dataDir,
      allowedDataSubdirs: rt.db.listProjects().map((p) => p.path),
      protectedFilePatterns: policy?.protectedFilePatterns,
      assertInside,
    });
  });

  handle("veloom:files:readEmlPreview", async (_e, filePath: string, projectRoot: string) => {
    const safeFile = await assertInside(filePath, projectRoot);
    return readWorkspaceEmlPreview(safeFile);
  });

  handle(
    "veloom:files:saveEmlAttachment",
    async (_e, filePath: string, projectRoot: string, attachmentIndex: number) => {
      const safeRoot = await assertInside(projectRoot, projectRoot);
      const safeFile = await assertInside(filePath, safeRoot);
      const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
      return saveWorkspaceEmlAttachment(safeFile, safeRoot, attachmentIndex, {
        dataDir: rt.dataDir,
        allowedDataSubdirs: rt.db.listProjects().map((p) => p.path),
        protectedFilePatterns: policy?.protectedFilePatterns,
        assertInside,
        onFileWritten: (absPath) => {
          markAppWritten(rt, absPath);
          rt.loomCore?.workspaceSaved?.(absPath);
        },
      });
    }
  );

  handle("veloom:files:compareDocuments", async (_e, input: DocumentCompareRequest) => {
    try {
      const safeRoot = await assertInside(input.projectRoot, input.projectRoot);
      const safeBase = await assertInside(input.basePath, safeRoot);
      const safeTarget = await assertInside(input.targetPath, safeRoot);
      const policy = await rt.configStore.getPermissionPolicy().catch(() => null);
      return await compareWorkspaceDocuments(
        {
          projectRoot: safeRoot,
          basePath: safeBase,
          targetPath: safeTarget,
          sheetAlignMode: input.sheetAlignMode,
        },
        {
          dataDir: rt.dataDir,
          allowedDataSubdirs: rt.db.listProjects().map((p) => p.path),
          protectedFilePatterns: policy?.protectedFilePatterns,
        }
      );
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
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
