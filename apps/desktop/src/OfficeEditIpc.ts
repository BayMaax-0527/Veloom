import type { OfficeWorkbenchEditInput, OfficeWorkbenchEditResult } from "@veloom/shared";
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
        const recheck = async () => {
          await assertInside(safeSource, safeRoot);
        };

        if (input.kind === "xlsx") {
          const res = await editXlsxInPlace(safeSource, input.ops, recheck);
          if (res.appliedOps > 0) {
            markAppWritten(rt, safeSource);
            rt.loomCore?.workspaceSaved?.(safeSource);
          }
          const incomplete = !res.ok || res.appliedOps < input.ops.length || res.skippedOps.length > 0;
          return {
            ok: !incomplete,
            path: res.path,
            appliedOps: res.appliedOps,
            summary: res.summary,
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
          const warnings = res.warnings ?? [];
          const fullyApplied = applied > 0 && applied >= input.ops.length && warnings.length === 0;
          return {
            ok: fullyApplied,
            path: res.path,
            appliedOps: applied,
            warnings,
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
        const warnings = res.warnings ?? [];
        const fullyApplied =
          res.appliedOps > 0 && res.appliedOps >= input.ops.length && warnings.length === 0;
        return {
          ok: fullyApplied,
          path: res.path,
          appliedOps: res.appliedOps,
          warnings,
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
