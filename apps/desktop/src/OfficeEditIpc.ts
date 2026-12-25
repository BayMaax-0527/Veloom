import type { OfficeWorkbenchEditInput, OfficeWorkbenchEditResult } from "@veloom/shared";
import { markAppWritten, type MainRuntime } from "./MainRuntime.js";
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
          return {
            ok: res.ok,
            path: res.path,
            appliedOps: res.appliedOps,
            summary: res.summary,
          };
        }

        if (input.kind === "docx") {
          const res = await editDocxInPlace(safeSource, input.ops, recheck);
          const applied = res.appliedOps ?? res.replacements + res.appendedParagraphs;
          if (applied > 0) {
            markAppWritten(rt, safeSource);
            rt.loomCore?.workspaceSaved?.(safeSource);
          }
          return {
            ok: true,
            path: res.path,
            appliedOps: applied,
            warnings: res.warnings,
          };
        }

        const res = await editPptxInPlace(safeSource, input.ops, recheck);
        if (res.appliedOps > 0) {
          markAppWritten(rt, safeSource);
          rt.loomCore?.workspaceSaved?.(safeSource);
        }
        return {
          ok: true,
          path: res.path,
          appliedOps: res.appliedOps,
          warnings: res.warnings,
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
