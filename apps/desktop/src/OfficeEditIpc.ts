import { lstat, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import type { OfficeWorkbenchEditInput, OfficeWorkbenchEditResult } from "@veloom/shared";
import { withPathWriteLock } from "@veloom/shared/DirectoryWriteLock.js";
import { editDelimitedBuffer } from "@veloom/shared/DelimitedInPlaceEditor.js";
import { editDocxBuffer, editXlsxBuffer } from "@veloom/shared/OfficeInPlaceEditor.js";
import { writeBufferAtomically } from "@veloom/shared/OfficeXmlHelpers.js";
import { editPptxBuffer } from "@veloom/shared/PptxInPlaceEditor.js";
import { MAX_OFFICE_ARCHIVE_BYTES } from "@veloom/shared/SafeOfficeZip.js";
import { capturePreEditSnapshot, computeFileRevisionSha256 } from "./FileSnapshotStore.js";
import type { MainRuntime } from "./MainRuntime.js";
import { markAppWritten } from "./MainRuntimeWorkspace.js";

async function pickNonCollidingOfficeCopyPath(sourcePath: string, suffix: string): Promise<string> {
  const dir = dirname(sourcePath);
  const ext = extname(sourcePath);
  const stem = basename(sourcePath, ext);
  let candidate = join(dir, `${stem}-${suffix}${ext}`);
  let seq = 2;
  while (
    await lstat(candidate)
      .then(() => true)
      .catch(() => false)
  ) {
    candidate = join(dir, `${stem}-${suffix}-${seq}${ext}`);
    seq += 1;
    if (seq > 200) break;
  }
  return candidate;
}

export function registerOfficeEditIpc(
  rt: MainRuntime,
  handle: ReturnType<typeof import("./SecureIpc.js").createScopedIpcRegistrar>,
  assertInside: (targetPath: string, projectRoot: string, allowMissing?: boolean) => Promise<string>
): void {
  handle(
    "veloom:files:editOffice",
    async (_e, input: OfficeWorkbenchEditInput): Promise<OfficeWorkbenchEditResult> => {
      try {
        const safeRoot = await assertInside(input.projectRoot, input.projectRoot);
        const safeSource = await assertInside(input.filePath, safeRoot);
        const info = await stat(safeSource);
        if (info.size > MAX_OFFICE_ARCHIVE_BYTES) {
          return {
            ok: false,
            error: `文件体积过大（${Math.round(info.size / (1024 * 1024))} MB），超出 32 MB 编辑上限`,
          };
        }

        if (input.saveAsCopy) {
          const targetCopy = await pickNonCollidingOfficeCopyPath(safeSource, "edited");
          const safeCopy = await assertInside(targetCopy, safeRoot, true);
          return await withPathWriteLock(safeCopy, async () => {
            const rawBuf = await readFile(safeSource);
            if (input.kind === "xlsx") {
              const res = await editXlsxBuffer(rawBuf, input.ops);
              const incomplete = !res.ok || res.appliedOps < input.ops.length || res.skippedOps.length > 0;
              let copyRev: string | null = null;
              if (res.appliedOps > 0 && !incomplete) {
                await writeBufferAtomically(safeCopy, res.buffer);
                markAppWritten(rt, safeCopy);
                rt.loomCore?.workspaceSaved?.(safeCopy);
                copyRev = await computeFileRevisionSha256(safeCopy);
              }
              return {
                ok: !incomplete,
                path: safeCopy,
                relativePath: relative(safeRoot, safeCopy).replaceAll("\\", "/"),
                appliedOps: res.appliedOps,
                summary: res.summary,
                ...(copyRev ? { revision: copyRev } : {}),
                ...(incomplete ? { error: res.summary } : {}),
              };
            }
            if (input.kind === "delimited") {
              const ext = extname(safeSource).toLowerCase() === ".tsv" ? ".tsv" : ".csv";
              const res = await editDelimitedBuffer(rawBuf, ext, input.ops);
              const incomplete = !res.ok || res.appliedOps < input.ops.length || res.skippedOps.length > 0;
              let copyRev: string | null = null;
              if (res.appliedOps > 0 && !incomplete) {
                await writeBufferAtomically(safeCopy, res.buffer);
                markAppWritten(rt, safeCopy);
                rt.loomCore?.workspaceSaved?.(safeCopy);
                copyRev = await computeFileRevisionSha256(safeCopy);
              }
              return {
                ok: !incomplete,
                path: safeCopy,
                relativePath: relative(safeRoot, safeCopy).replaceAll("\\", "/"),
                appliedOps: res.appliedOps,
                summary: res.summary,
                ...(copyRev ? { revision: copyRev } : {}),
                ...(incomplete ? { error: res.summary } : {}),
              };
            }
            if (input.kind === "docx") {
              const res = await editDocxBuffer(rawBuf, input.ops);
              const applied = res.appliedOps ?? res.replacements + res.appendedParagraphs;
              const warnings = res.warnings ?? [];
              const fullyApplied = applied > 0 && applied >= input.ops.length && warnings.length === 0;
              let copyRev: string | null = null;
              if (fullyApplied) {
                await writeBufferAtomically(safeCopy, res.buffer);
                markAppWritten(rt, safeCopy);
                rt.loomCore?.workspaceSaved?.(safeCopy);
                copyRev = await computeFileRevisionSha256(safeCopy);
              }
              return {
                ok: fullyApplied,
                path: safeCopy,
                relativePath: relative(safeRoot, safeCopy).replaceAll("\\", "/"),
                appliedOps: applied,
                warnings,
                ...(copyRev ? { revision: copyRev } : {}),
                ...(!fullyApplied
                  ? {
                      error:
                        warnings.length > 0
                          ? warnings.join("；")
                          : applied === 0
                            ? "未能应用任何 Word 修改操作"
                            : `仅应用了 ${applied}/${input.ops.length} 项 Word 修改操作`,
                    }
                  : {}),
              };
            }
            const res = await editPptxBuffer(rawBuf, input.ops);
            const warnings = res.warnings ?? [];
            const fullyApplied =
              res.appliedOps > 0 && res.appliedOps >= input.ops.length && warnings.length === 0;
            let copyRev: string | null = null;
            if (fullyApplied) {
              await writeBufferAtomically(safeCopy, res.buffer);
              markAppWritten(rt, safeCopy);
              rt.loomCore?.workspaceSaved?.(safeCopy);
              copyRev = await computeFileRevisionSha256(safeCopy);
            }
            return {
              ok: fullyApplied,
              path: safeCopy,
              relativePath: relative(safeRoot, safeCopy).replaceAll("\\", "/"),
              appliedOps: res.appliedOps,
              warnings,
              ...(copyRev ? { revision: copyRev } : {}),
              ...(!fullyApplied
                ? {
                    error:
                      warnings.length > 0
                        ? warnings.join("；")
                        : res.appliedOps === 0
                          ? "未能应用任何 PPT 修改操作"
                          : `仅应用了 ${res.appliedOps}/${input.ops.length} 项 PPT 修改操作`,
                  }
                : {}),
            };
          });
        }

        const currentRev = await computeFileRevisionSha256(safeSource);
        if (input.expectedRevision && input.expectedRevision !== currentRev) {
          return {
            ok: false,
            conflict: true,
            revision: currentRev ?? undefined,
            error: "文件已被外部修改，请先刷新后再应用改动（当前草稿已保留）",
          };
        }

        const recheck = async () => {
          await assertInside(safeSource, safeRoot);
          if (
            input.expectedRevision &&
            (await computeFileRevisionSha256(safeSource)) !== input.expectedRevision
          ) {
            throw new Error("文件已被外部修改，请先刷新后再应用改动（当前草稿已保留）");
          }
        };

        return await withPathWriteLock(safeSource, async () => {
          await recheck();
          const rawBuf = await readFile(safeSource);

          if (input.kind === "xlsx" || input.kind === "delimited") {
            const res =
              input.kind === "delimited"
                ? await editDelimitedBuffer(
                    rawBuf,
                    extname(safeSource).toLowerCase() === ".tsv" ? ".tsv" : ".csv",
                    input.ops
                  )
                : await editXlsxBuffer(rawBuf, input.ops);
            const incomplete = !res.ok || res.appliedOps < input.ops.length || res.skippedOps.length > 0;
            if (res.appliedOps > 0 && !incomplete) {
              await capturePreEditSnapshot(rt.dataDir, safeSource).catch(() => {});
              await writeBufferAtomically(safeSource, res.buffer, recheck);
              markAppWritten(rt, safeSource);
              rt.loomCore?.workspaceSaved?.(safeSource);
            }
            const nextRev = await computeFileRevisionSha256(safeSource);
            return {
              ok: !incomplete,
              path: safeSource,
              appliedOps: res.appliedOps,
              summary: res.summary,
              ...(nextRev ? { revision: nextRev } : {}),
              ...(incomplete ? { error: res.summary } : {}),
            };
          }

          if (input.kind === "docx") {
            const res = await editDocxBuffer(rawBuf, input.ops);
            const applied = res.appliedOps ?? res.replacements + res.appendedParagraphs;
            const warnings = res.warnings ?? [];
            const fullyApplied = applied > 0 && applied >= input.ops.length && warnings.length === 0;
            if (fullyApplied) {
              await capturePreEditSnapshot(rt.dataDir, safeSource).catch(() => {});
              await writeBufferAtomically(safeSource, res.buffer, recheck);
              markAppWritten(rt, safeSource);
              rt.loomCore?.workspaceSaved?.(safeSource);
            }
            const nextRev = await computeFileRevisionSha256(safeSource);
            return {
              ok: fullyApplied,
              path: safeSource,
              appliedOps: applied,
              warnings,
              ...(nextRev ? { revision: nextRev } : {}),
              ...(!fullyApplied
                ? {
                    error:
                      warnings.length > 0
                        ? warnings.join("；")
                        : applied === 0
                          ? "未能应用任何 Word 修改操作"
                          : `仅应用了 ${applied}/${input.ops.length} 项 Word 修改操作`,
                  }
                : {}),
            };
          }

          const res = await editPptxBuffer(rawBuf, input.ops);
          const warnings = res.warnings ?? [];
          const fullyApplied =
            res.appliedOps > 0 && res.appliedOps >= input.ops.length && warnings.length === 0;
          if (fullyApplied) {
            await capturePreEditSnapshot(rt.dataDir, safeSource).catch(() => {});
            await writeBufferAtomically(safeSource, res.buffer, recheck);
            markAppWritten(rt, safeSource);
            rt.loomCore?.workspaceSaved?.(safeSource);
          }
          const nextRev = await computeFileRevisionSha256(safeSource);
          return {
            ok: fullyApplied,
            path: safeSource,
            appliedOps: res.appliedOps,
            warnings,
            ...(nextRev ? { revision: nextRev } : {}),
            ...(!fullyApplied
              ? {
                  error:
                    warnings.length > 0
                      ? warnings.join("；")
                      : res.appliedOps === 0
                        ? "未能应用任何 PPT 修改操作"
                        : `仅应用了 ${res.appliedOps}/${input.ops.length} 项 PPT 修改操作`,
                }
              : {}),
          };
        });
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  );
}
