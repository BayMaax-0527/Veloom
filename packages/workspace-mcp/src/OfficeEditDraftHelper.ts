import type { DocxEditOp, PptxEditOp, XlsxEditOp } from "@veloom/shared/OfficeInPlaceEditor.js";
import type { OfficeWrite } from "@veloom/shared/OfficeXmlHelpers.js";
import { z } from "zod";
import { notifyOfficeFileWritten, requestOfficeDraftStaging } from "./OfficeWriteApproval.js";

export const OFFICE_EDIT_DRAFT_SCHEMA_FIELDS = {
  mode: z
    .enum(["propose", "apply"])
    .optional()
    .describe(
      "Default 'propose' stages a non-destructive red/green diff draft; 'apply' overwrites in place."
    ),
  rationale: z.string().optional().describe("Short summary of why this edit is proposed"),
};

export type OfficeEditApprovalFn = (
  rawPath: string,
  ops: (DocxEditOp | PptxEditOp | XlsxEditOp)[]
) => Promise<{
  absPath: string;
  recheck?: () => Promise<void>;
  record?: (written: OfficeWrite) => void;
}>;

export async function runWorkspaceOfficeEdit<
  TOp extends DocxEditOp | PptxEditOp | XlsxEditOp,
  TRes extends { written?: OfficeWrite },
>(params: {
  tool: "veloom_edit_xlsx" | "veloom_edit_docx" | "veloom_edit_pptx";
  path: string;
  ops: TOp[];
  mode?: "propose" | "apply";
  rationale?: string;
  approvalEndpoint?: string;
  approveEdit: OfficeEditApprovalFn;
  applyInPlace: (absPath: string, ops: TOp[], recheck?: () => Promise<void>) => Promise<TRes>;
}): Promise<{ isError?: true; content: Array<{ type: "text"; text: string }> }> {
  const { tool, path, ops, mode, rationale, approvalEndpoint, approveEdit, applyInPlace } = params;
  if (approvalEndpoint && mode !== "apply") {
    const staged = await requestOfficeDraftStaging(approvalEndpoint, {
      tool,
      path,
      ops,
      ...(rationale ? { rationale } : {}),
    });
    if (!staged.unsupported) {
      return {
        ...(staged.isError ? { isError: true } : {}),
        content: [{ type: "text", text: staged.outputText }],
      };
    }
    // Managed workspaces (e.g. Loomi `loomi:*`) have no workbench drafts directory;
    // cleanly fall through to approval-gated in-place apply instead of deterministically failing.
  }
  const { absPath, recheck, record } = await approveEdit(path, ops);
  const res = await applyInPlace(absPath, ops, recheck);
  if (!res.written && "changedSheets" in res && "ok" in res && res.ok)
    return { content: [{ type: "text", text: JSON.stringify({ ...res, changed: false }) }] };
  if (!res.written) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ ...res, ok: false, changed: false }) }],
    };
  }
  record?.(res.written);
  if (approvalEndpoint) await notifyOfficeFileWritten(approvalEndpoint, absPath);
  return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
}
