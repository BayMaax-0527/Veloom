import { z } from "zod";
import { GLOBAL_LOOM_ID, type LoomActionItem, type LoomDomainScope } from "../../../shared/src/LoomTypes.js";
import { key } from "./Contracts.js";

const id = z.string().min(1).max(256);
const date = z
  .string()
  .max(80)
  .refine((x) => Number.isFinite(Date.parse(x)), "日期无效")
  .nullish();
const domainScope = z.enum(["work", "personal"]);
const editable = {
  title: z.string().trim().min(1).max(500),
  notes: z.string().max(120000).optional(),
  domainScope,
  dueAt: date,
};
export const command = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("create"), ...editable }),
  z.strictObject({ op: z.literal("update"), actionId: id, ...editable }),
  z.strictObject({ op: z.literal("domain"), actionId: id, domainScope }),
  z.strictObject({ op: z.literal("snooze"), actionId: id, until: date }),
  z.strictObject({ op: z.literal("complete"), actionId: id, note: z.string().max(12000).optional() }),
  z.strictObject({ op: z.literal("dismiss"), actionId: id, suppressCategory: z.boolean().optional() }),
  z.strictObject({
    op: z.enum(["reopen", "delete", "view", "pin", "unpin"]),
    actionId: id,
  }),
  z.strictObject({ op: z.literal("dismissCloseHint"), actionId: id, hint: z.string().max(600) }),
]);
export type TaskOperation = z.infer<typeof command>;

export function base(
  actionId: string,
  title: string,
  domain: LoomDomainScope,
  createdAt: string,
  updatedAt = createdAt
): LoomActionItem {
  return {
    actionId,
    projectId: GLOBAL_LOOM_ID,
    actionKind: "todo",
    origin: "user",
    domainScope: domain,
    status: "pending",
    title,
    shortLabel: title,
    ownerPrincipal: "本人",
    reasoningView: {
      origin: "本人添加",
      goal: title,
      considerations: "",
      risks: [],
      appliedRules: [],
      simulationCheck: "",
    },
    compiledAnchorIds: [],
    compiledInferenceIds: [],
    compiledRuleIds: [],
    evidenceVersionIds: [],
    conflictSlotKey: null,
    threadKey: null,
    fingerprint: key(actionId, updatedAt),
    staleNeedsRefresh: false,
    staleReason: null,
    approvalHash: null,
    aiDraftText: null,
    draftText: null,
    dispatchPreview: null,
    aiExecutionPlan: null,
    executionPlan: null,
    linkedSessionId: null,
    executionSummary: null,
    producedArtifacts: [],
    decisionOptions: [],
    chosenOptionId: null,
    chosenSummary: null,
    createdAt,
    updatedAt,
  };
}
