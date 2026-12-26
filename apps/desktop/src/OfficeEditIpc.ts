import type { OfficeWorkbenchEditInput, OfficeWorkbenchEditResult } from "@veloom/shared";
import { capturePreEditSnapshot, computeFileRevisionSha256 } from "./FileSnapshotStore.js";
import type { MainRuntime } from "./MainRuntime.js";
import { markAppWritten } from "./MainRuntimeWorkspace.js";
import { editDocxInPlace, editPptxInPlace, editXlsxInPlace } from "./OfficeInPlaceEditor.js";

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
        const currentRev = await computeFileRevisionSha256(safeSource);
        if (input.expectedRevision && input.expectedRevision !== currentRev) {
          return {
            ok: false,
            conflict: true,
            revision: currentRev ?? undefined,
            error: "文件已被外部修改，请先刷新后再应用改动（当前草稿已保留）",
          };
        }
        await capturePreEditSnapshot(rt.dataDir, safeSource).catch(() => {});
        const recheck = async () => {
          await assertInside(safeSource, safeRoot);
          // The initial check precedes the per-file write lock. Recheck under
          // that lock and immediately before replacing the file.
          if (
            input.expectedRevision &&
            (await computeFileRevisionSha256(safeSource)) !== input.expectedRevision
          ) {
            throw new Error("文件已被外部修改，请先刷新后再应用改动（当前草稿已保留）");
          }
        };

        if (input.kind === "xlsx") {
          const res = await editXlsxInPlace(safeSource, input.ops, recheck);
          if (res.appliedOps > 0) {
            markAppWritten(rt, safeSource);
            rt.loomCore?.workspaceSaved?.(safeSource);
          }
          const nextRev = await computeFileRevisionSha256(safeSource);
          const incomplete = !res.ok || res.appliedOps < input.ops.length || res.skippedOps.length > 0;
          return {
            ok: !incomplete,
            path: res.path,
            appliedOps: res.appliedOps,
            summary: res.summary,
            ...(nextRev ? { revision: nextRev } : {}),
            ...(incomplete ? { error: res.summary } : {}),
          };
        }

        if (input.kind === "docx") {
          const res = await editDocxInPlace(safeSource, input.ops, recheck);
          const applied = res.appliedOps ?? res.replacements + res.appendedParagraphs;
          if (applied > 0) {
            markAppWritten(rt, safeSource);
            rt.loomCore?.workspaceSaved?.(safeSource);
          }
          const nextRev = await computeFileRevisionSha256(safeSource);
          const warnings = res.warnings ?? [];
          const fullyApplied = applied > 0 && applied >= input.ops.length && warnings.length === 0;
          return {
            ok: fullyApplied,
            path: res.path,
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

        const res = await editPptxInPlace(safeSource, input.ops, recheck);
        if (res.appliedOps > 0) {
          markAppWritten(rt, safeSource);
          rt.loomCore?.workspaceSaved?.(safeSource);
        }
        const nextRev = await computeFileRevisionSha256(safeSource);
        const warnings = res.warnings ?? [];
        const fullyApplied =
          res.appliedOps > 0 && res.appliedOps >= input.ops.length && warnings.length === 0;
        return {
          ok: fullyApplied,
          path: res.path,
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
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  );
}
