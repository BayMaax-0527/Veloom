import type {
  DeliverableFacet,
  DeliverableFacetContext,
  DeliverableFacetResult,
  DeliverableFacetVerification,
} from "@loomer/core/proactive";
import type { LiteFilePlan } from "@veloom/shared/LoomLite.js";
import {
  extractExplicitCurrencyAmountsInYuan,
  preparedFilePlanSchema,
  verifyDraftAmountsAgainstWorkbook,
} from "../lite/LoomDraftAmountAudit.js";
import {
  createVeloomFileDisposalPort,
  createVeloomModelPolicyHook,
  createVeloomSurfaceExtension,
  VELOOM_SURFACE_SCHEMA_SQL,
  type VeloomSurfaceStateRow,
  validateVeloomSurfaceRow,
} from "./VeloomStoragePorts.js";

export {
  createVeloomFileDisposalPort,
  createVeloomModelPolicyHook,
  createVeloomSurfaceExtension,
  VELOOM_SURFACE_SCHEMA_SQL,
  type VeloomSurfaceStateRow,
  validateVeloomSurfaceRow,
};

export interface VeloomOfficeFacetInput {
  /** Candidate 5-op Office/Excel/Docx file plan items (`replace_text`, `replace_hunks`, `move_detail`, `update_cells`, `append_detail_row`). */
  plans: readonly unknown[];
  /** Optional pre-verified `LiteFilePlan` records (including workbook totals) for draft amount auditing. */
  verifiedPlans?: readonly LiteFilePlan[];
  /** Optional companion reply/summary draft body checked against verified workbook totals. */
  draftBody?: string;
  chosenOptionId?: string;
  /** Optional host plan verifier matching `LiteIO["verifyPlan"]`. */
  verifyPlan?: (plan: LiteFilePlan) => Promise<LiteFilePlan>;
}

export interface VeloomOfficeFacetData {
  plans: LiteFilePlan[];
  draftAmountsInYuan: number[];
  workbookAmountAuditPassed: boolean;
}

/**
 * Veloom Office/Excel/Docx 5-op deliverable facet plugin wrapping `LoomPrepare` /
 * `LoomDraftAmountAudit` for `@loomer/core/proactive`'s `DeliverableFacetRegistry`.
 */
export function createVeloomOfficeDeliverableFacet(
  options: { verifyPlan?: (plan: LiteFilePlan) => Promise<LiteFilePlan> } = {}
): DeliverableFacet<VeloomOfficeFacetInput, VeloomOfficeFacetData> {
  return {
    id: "veloom.office",
    kind: "filePlans",
    description:
      "Veloom Office/Workbook 5-op file revision planner & workbook amount reconciliation auditor.",
    supports(context: DeliverableFacetContext): boolean {
      return (
        context.originals.some((o) => o.locator.trim().length > 0) ||
        Boolean(context.metadata?.allowOfficePlans)
      );
    },
    async prepare(
      input: VeloomOfficeFacetInput,
      context: DeliverableFacetContext
    ): Promise<DeliverableFacetResult<VeloomOfficeFacetData>> {
      const parsedPlans: LiteFilePlan[] = [];
      const warnings: string[] = [];
      const verifyFn = input.verifyPlan ?? options.verifyPlan;

      if (input.verifiedPlans?.length) {
        for (const p of input.verifiedPlans) {
          parsedPlans.push(verifyFn && !p.verified ? await verifyFn(p) : p);
        }
      }

      for (let i = 0; i < (input.plans ?? []).length; i += 1) {
        const checked = preparedFilePlanSchema.safeParse(input.plans[i]);
        if (!checked.success) {
          warnings.push(
            `Plan #${i + 1} skipped: ${checked.error.issues[0]?.message ?? "invalid 5-op file plan"}`
          );
          continue;
        }
        const raw = checked.data;
        const basePlan: LiteFilePlan = {
          id: raw.id ?? `veloom-office-plan-${i + 1}`,
          title: raw.title ?? context.title,
          fileRef: raw.fileRef,
          preview: "",
          revision: 1,
          ...(raw.optionId ? { optionId: raw.optionId } : {}),
          intent: raw.intent as LiteFilePlan["intent"],
        };
        parsedPlans.push(verifyFn ? await verifyFn(basePlan) : basePlan);
      }

      const draftAmountsInYuan = input.draftBody ? extractExplicitCurrencyAmountsInYuan(input.draftBody) : [];
      const sourceTexts = context.originals.map((o) => o.raw_text);
      const workbookAmountAuditPassed = input.draftBody
        ? verifyDraftAmountsAgainstWorkbook(input.draftBody, parsedPlans, input.chosenOptionId, sourceTexts)
        : true;

      return {
        facetId: "veloom.office",
        kind: "filePlans",
        title: context.title,
        data: {
          plans: parsedPlans,
          draftAmountsInYuan,
          workbookAmountAuditPassed,
        },
        previewText: parsedPlans.map((p) => `${p.title ?? p.id} (${p.fileRef})`).join("\n"),
        ...(warnings.length > 0 ? { warnings } : {}),
        verified: workbookAmountAuditPassed,
      };
    },
    verify(result: DeliverableFacetResult<VeloomOfficeFacetData>): DeliverableFacetVerification {
      if (!result.data.workbookAmountAuditPassed) {
        return {
          ok: false,
          error: "Draft currency figures do not reconcile with verified workbook totals",
        };
      }
      return {
        ok: true,
        ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      };
    },
  };
}
