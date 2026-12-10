import { z } from "zod";
import type {
  LoomActionKind,
  LoomConsolidateOptions,
  LoomDocCadence,
  LoomDocLinkKind,
  LoomDocRhythm,
  LoomDocRole,
  LoomEdgeKind,
  LoomInferenceKind,
  LoomLifecycle,
  LoomPhase,
  LoomRuleStrength,
  LoomTemperature,
} from "../../shared/src/LoomTypes.js";
import { journalCycleWrite } from "./FastCycleJournal.js";
import { LoomGuardrailError } from "./Guardrails.js";
import type { LoomKernel } from "./Kernel.js";
import { parseMarkdownSections } from "./MarkdownSections.js";

export type LoomPrimitiveName =
  | "loom_sense_delta"
  | "loom_list_clusters"
  | "loom_search_docs"
  | "loom_read_doc"
  | "loom_list_doc_links"
  | "loom_traverse_inferences"
  | "loom_get_user_context"
  | "loom_read_evidence"
  | "loom_record_evidence"
  | "loom_upsert_doc"
  | "loom_link_docs"
  | "loom_unlink_docs"
  | "loom_upsert_inference"
  | "loom_propose_user_rule"
  | "loom_learn_owner_alias"
  | "loom_consolidate_loom"
  | "loom_submit_action";

/**
 * CoALA Phase-Scoped Action Space (Section 5 of loom-reasoning-engine.md):
 * - chat_read:   6 read-only Retrieval primitives (zero mutation risk in daily chat)
 * - distill:     Stage 1 single-source learning (NO submit_action, NO rule overwrite)
 * - reason:      Stage 2 cluster-scoped reasoning & simulation (NO upsert_doc, NO consolidate)
 * - consolidate: Slow Gardener consolidation (NO submit_action, NO raw evidence ingest)
 */
export const PHASE_ALLOWED_TOOLS: Record<LoomPhase, ReadonlySet<LoomPrimitiveName>> = {
  chat_read: new Set<LoomPrimitiveName>([
    "loom_list_clusters",
    "loom_search_docs",
    "loom_read_doc",
    "loom_list_doc_links",
    "loom_traverse_inferences",
    "loom_get_user_context",
    "loom_read_evidence",
  ]),
  distill: new Set<LoomPrimitiveName>([
    "loom_list_clusters",
    "loom_search_docs",
    "loom_read_doc",
    "loom_list_doc_links",
    "loom_traverse_inferences",
    "loom_read_evidence",
    "loom_record_evidence",
    "loom_upsert_doc",
    "loom_link_docs",
    "loom_unlink_docs",
    "loom_upsert_inference",
    "loom_learn_owner_alias",
  ]),
  reason: new Set<LoomPrimitiveName>([
    "loom_list_clusters",
    "loom_search_docs",
    "loom_read_doc",
    "loom_list_doc_links",
    "loom_traverse_inferences",
    "loom_get_user_context",
    "loom_read_evidence",
    "loom_submit_action",
  ]),
  consolidate: new Set<LoomPrimitiveName>([
    "loom_list_clusters",
    "loom_search_docs",
    "loom_read_doc",
    "loom_list_doc_links",
    "loom_traverse_inferences",
    "loom_get_user_context",
    "loom_read_evidence",
    "loom_upsert_doc",
    "loom_link_docs",
    "loom_unlink_docs",
    "loom_upsert_inference",
    "loom_propose_user_rule",
    "loom_learn_owner_alias",
    "loom_consolidate_loom",
  ]),
};

export function getAllowedToolsForPhase(
  phase: LoomPhase,
  options?: { allowExplicitChatWrites?: boolean }
): LoomPrimitiveName[] {
  const allowed = new Set<LoomPrimitiveName>(PHASE_ALLOWED_TOOLS[phase]);
  if (phase === "chat_read" && options?.allowExplicitChatWrites) {
    allowed.add("loom_propose_user_rule");
    allowed.add("loom_submit_action");
  }
  return [...allowed];
}

export function isToolAllowedInPhase(
  phase: LoomPhase,
  toolName: string,
  options?: { allowExplicitChatWrites?: boolean }
): toolName is LoomPrimitiveName {
  if (PHASE_ALLOWED_TOOLS[phase].has(toolName as LoomPrimitiveName)) return true;
  if (
    phase === "chat_read" &&
    options?.allowExplicitChatWrites &&
    (toolName === "loom_propose_user_rule" || toolName === "loom_submit_action")
  ) {
    return true;
  }
  return false;
}

export interface LoomToolSpec {
  name: LoomPrimitiveName;
  title: string;
  description: string;
  zodShape: Record<string, z.ZodTypeAny>;
  jsonSchema: Record<string, unknown>;
}

const DOC_ROLES = ["entity", "matter", "domain", "case", "playbook"] as const satisfies readonly LoomDocRole[];
const LIFECYCLES = ["active", "disputed", "superseded", "hypothesis"] as const satisfies readonly LoomLifecycle[];
const TEMPS = ["hot", "warm", "cold"] as const satisfies readonly LoomTemperature[];
const EDGE_KINDS = [
  "supersedes", "refines", "contradicts",
  "precedes",
  "owned_by", "decided_by", "involves",
  "parent_of",
  "causes", "blocks", "depends_on",
  "governed_by",
] as const satisfies readonly LoomEdgeKind[];
const INF_KINDS = ["conclusion", "conflict", "risk", "hypothesis"] as const satisfies readonly LoomInferenceKind[];
const ACTION_KINDS = ["decision", "draft", "plan", "todo"] as const satisfies readonly LoomActionKind[];
const RULE_STRENGTHS = ["hard", "soft"] as const satisfies readonly LoomRuleStrength[];

export const LOOM_TOOL_SPECS: Record<LoomPrimitiveName, LoomToolSpec> = {
  loom_sense_delta: {
    name: "loom_sense_delta",
    title: "Inspect Space Loom Delta Status",
    description: "Inspect current Loom quota, stale docs pending refresh, and pending action counts for this space.",
    zodShape: {},
    jsonSchema: { type: "object", properties: {} },
  },
  loom_list_clusters: {
    name: "loom_list_clusters",
    title: "List Active Loom Clusters (Level 1 Retrieval)",
    description: "Level-1 macro retrieval: return the space Owner Block (self anchor) and 5-8 active theme clusters.",
    zodShape: {},
    jsonSchema: { type: "object", properties: {} },
  },
  loom_search_docs: {
    name: "loom_search_docs",
    title: "Search Loom Index Layer (Level 2 Retrieval)",
    description: "Level-2 CJK-safe relevance search across the <=300 Loom docs (5 roles: entity/matter/domain/case/playbook). Ranks by title/alias/tag/summary/body relevance. Skips cold docs by default.",
    zodShape: {
      query: z.string().optional().describe("Search keywords (supports Chinese substrings and English)"),
      role: z.enum(DOC_ROLES).optional().describe("Filter by memory role: entity | matter | domain | case | playbook"),
      lifecycle: z.enum(LIFECYCLES).optional(),
      includeCold: z.boolean().optional().describe("Include cold/dormant docs (default false)"),
      limit: z.number().int().min(1).max(50).optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        role: { type: "string", enum: [...DOC_ROLES] },
        lifecycle: { type: "string", enum: [...LIFECYCLES] },
        includeCold: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
    },
  },
  loom_read_doc: {
    name: "loom_read_doc",
    title: "Read Loom Document Semantic or Body Layer (Level 3/4 Retrieval)",
    description: "Read a Loom doc by docId or slug. layer='semantic' returns compact summary + paragraph anchors + claims (auto-falls back to latest Body when semantic_stale=1); layer='body' returns pure Markdown.",
    zodShape: {
      docIdOrSlug: z.string().describe("Document docId or slug"),
      layer: z.enum(["semantic", "body", "full"]).optional().describe("semantic (default) | body | full"),
    },
    jsonSchema: {
      type: "object",
      properties: {
        docIdOrSlug: { type: "string" },
        layer: { type: "string", enum: ["semantic", "body", "full"] },
      },
      required: ["docIdOrSlug"],
    },
  },
  loom_traverse_inferences: {
    name: "loom_traverse_inferences",
    title: "Traverse Inference Star Graph (Level 3 Retrieval)",
    description: "Traverse 1-2 hops of conclusions, conflicts, risks, typed edges, and supporting doc paragraph anchors.",
    zodShape: {
      seedIds: z.array(z.string()).optional(),
      slotKey: z.string().optional(),
      hops: z.union([z.literal(1), z.literal(2)]).optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        seedIds: { type: "array", items: { type: "string" } },
        slotKey: { type: "string" },
        hops: { type: "integer", enum: [1, 2] },
      },
    },
  },
  loom_get_user_context: {
    name: "loom_get_user_context",
    title: "Get Owner Block, Bucketed Rules & Recent Few-Shot Context",
    description: "Fetch the space self anchor (Owner Block), immutable human_authored rules, enabled AI-learned rules, and recent ~20 Few-Shot edit/feedback samples for target audience/channel.",
    zodShape: {
      audience: z.string().optional(),
      channel: z.string().optional(),
      docKind: z.string().optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        audience: { type: "string" },
        channel: { type: "string" },
        docKind: { type: "string" },
      },
    },
  },
  loom_read_evidence: {
    name: "loom_read_evidence",
    title: "Read Raw Evidence Slices",
    description: "Fetch immutable raw evidence excerpts by versionId for exact grounding verification.",
    zodShape: {
      versionIds: z.array(z.string()).min(1),
    },
    jsonSchema: {
      type: "object",
      properties: {
        versionIds: { type: "array", items: { type: "string" }, minItems: 1 },
      },
      required: ["versionIds"],
    },
  },
  loom_record_evidence: {
    name: "loom_record_evidence",
    title: "Record Single-Source Evidence Slice",
    description: "Persist an immutable raw source slice with cross-channel mirror dedup and single-source isolation key.",
    zodShape: {
      sourceKind: z.enum(["chat_window", "workspace_file", "external_plugin", "human_decision", "human_edit", "human_marked_done", "dispatch_receipt"]),
      sourceLocator: z.string(),
      channelId: z.string(),
      isolationKey: z.string(),
      eventAt: z.string(),
      actorPrincipal: z.string().optional(),
      isOwnerAction: z.boolean().optional(),
      excerpt: z.string(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        sourceKind: { type: "string" },
        sourceLocator: { type: "string" },
        channelId: { type: "string" },
        isolationKey: { type: "string" },
        eventAt: { type: "string" },
        actorPrincipal: { type: "string" },
        isOwnerAction: { type: "boolean" },
        excerpt: { type: "string" },
      },
      required: ["sourceKind", "sourceLocator", "channelId", "isolationKey", "eventAt", "excerpt"],
    },
  },
  loom_list_doc_links: {
    name: "loom_list_doc_links",
    title: "List Explicit Doc-to-Doc Clue Links",
    description: "Read restrained strong semantic clue links between Loom documents (optionally filtered by docIds) to traverse cross-document context.",
    zodShape: {
      docIds: z.array(z.string()).optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        docIds: { type: "array", items: { type: "string" } },
      },
    },
  },
  loom_upsert_doc: {
    name: "loom_upsert_doc",
    title: "Upsert Loom Document (Body + Anchors + Semantic + Index)",
    description: "Atomically create or update one of the <=300 pure Markdown Loom docs (<=50,000 chars per doc, <=1,000,000 total chars) with section anchors, cadence/rhythm, sensitivity, 3-hit human-edit soft protection, and deliverable separation. When updating an existing docId, read full body first via loom_read_doc(docId, 'full') and pass baseBodyHash to avoid blindly dropping earlier sections.",
    zodShape: {
      docId: z.string().optional(),
      slug: z.string().optional(),
      title: z.string(),
      role: z.enum(DOC_ROLES),
      lifecycle: z.enum(LIFECYCLES).optional(),
      temperature: z.enum(TEMPS).optional(),
      cadence: z.enum(["evergreen", "one_off", "cyclic"]).optional(),
      rhythm: z.object({
        frequency: z.enum(["weekly", "monthly", "quarterly", "semiannual", "yearly"]),
        anchorHint: z.string().optional(),
        anchorMonths: z.array(z.number().int().min(1).max(12)).optional(),
        anchorDayOfMonth: z.number().int().min(1).max(31).optional(),
        anchorWeekday: z.number().int().min(0).max(6).optional(),
        leadDays: z.number().int().min(0).max(60).optional(),
      }).nullable().optional(),
      sensitivity: z.enum(["public", "internal", "confidential"]).optional(),
      body: z.string().describe("Pure Markdown body with ## headings (zero YAML frontmatter, <=50,000 chars)"),
      semanticSummary: z.string(),
      tags: z.array(z.string()).optional(),
      entityKeys: z.array(z.string()).optional(),
      eventAt: z.string(),
      evidenceVersionIds: z.array(z.string()).min(1),
      baseBodyHash: z.string().optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        docId: { type: "string" },
        slug: { type: "string" },
        title: { type: "string" },
        role: { type: "string", enum: [...DOC_ROLES] },
        lifecycle: { type: "string", enum: [...LIFECYCLES] },
        temperature: { type: "string", enum: [...TEMPS] },
        cadence: { type: "string", enum: ["evergreen", "one_off", "cyclic"] },
        rhythm: { type: "object" },
        sensitivity: { type: "string", enum: ["public", "internal", "confidential"] },
        body: { type: "string" },
        semanticSummary: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        entityKeys: { type: "array", items: { type: "string" } },
        eventAt: { type: "string" },
        evidenceVersionIds: { type: "array", items: { type: "string" }, minItems: 1 },
        baseBodyHash: { type: "string" },
      },
      required: ["title", "role", "body", "semanticSummary", "eventAt", "evidenceVersionIds"],
    },
  },
  loom_link_docs: {
    name: "loom_link_docs",
    title: "Upsert Strong Semantic Clue Link Between Docs",
    description: "Connect two existing Loom documents with a restrained strong semantic clue edge (involves, owned_by, depends_on, constrains, contradicts, informs, derived_from, part_of, continues). Always write a concrete 8-24 char causal/trigger phrase in `label` (never vague '相关'); avoid weak noise links.",
    zodShape: {
      sourceDocId: z.string(),
      targetDocId: z.string(),
      linkKind: z.enum(["involves", "owned_by", "depends_on", "constrains", "contradicts", "informs", "derived_from", "part_of", "continues"]),
      label: z.string().optional().describe("Concrete 8-24 char causal/trigger phrase explaining why linking these docs prevents mistakes or informs reasoning"),
      strength: z.number().min(0.2).max(1).optional(),
      evidenceVersionIds: z.array(z.string()).optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        sourceDocId: { type: "string" },
        targetDocId: { type: "string" },
        linkKind: { type: "string", enum: ["involves", "owned_by", "depends_on", "constrains", "contradicts", "informs", "derived_from", "part_of", "continues"] },
        label: { type: "string" },
        strength: { type: "number" },
        evidenceVersionIds: { type: "array", items: { type: "string" } },
      },
      required: ["sourceDocId", "targetDocId", "linkKind"],
    },
  },
  loom_unlink_docs: {
    name: "loom_unlink_docs",
    title: "Remove Obsolete or Weak Doc Clue Link",
    description: "Prune an obsolete, reversed, or weak/noisy clue edge between two Loom documents by linkId or by sourceDocId + targetDocId (optionally narrowed by linkKind).",
    zodShape: {
      linkId: z.string().optional().describe("Exact linkId to remove"),
      sourceDocId: z.string().optional().describe("One endpoint docId (used with targetDocId when linkId is omitted)"),
      targetDocId: z.string().optional().describe("Other endpoint docId (used with sourceDocId when linkId is omitted)"),
      linkKind: z.enum(["involves", "owned_by", "depends_on", "constrains", "contradicts", "informs", "derived_from", "part_of", "continues"]).optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        linkId: { type: "string" },
        sourceDocId: { type: "string" },
        targetDocId: { type: "string" },
        linkKind: { type: "string", enum: ["involves", "owned_by", "depends_on", "constrains", "contradicts", "informs", "derived_from", "part_of", "continues"] },
      },
    },
  },
  loom_upsert_inference: {
    name: "loom_upsert_inference",
    title: "Upsert Inference Node & Typed Relation Edges",
    description: "Create or update an inference Star node (conclusion/conflict/risk/hypothesis) grounded in doc paragraph anchors and raw evidence, with monotonic event_at and typed edges.",
    zodShape: {
      id: z.string().optional(),
      kind: z.enum(INF_KINDS),
      title: z.string(),
      summary: z.string(),
      lifecycle: z.enum(LIFECYCLES).optional(),
      slotKey: z.string().optional(),
      scopeDomain: z.string().optional(),
      eventAt: z.string(),
      confidence: z.number().min(0).max(1),
      ownerPrincipal: z.string().optional(),
      anchorRefs: z.array(z.object({ docId: z.string(), anchorId: z.string(), relationLabel: z.string().optional() })),
      evidenceVersionIds: z.array(z.string()).min(1),
      humanEditConflictNote: z.string().optional(),
      edges: z.array(z.object({
        targetId: z.string(),
        edgeKind: z.enum(EDGE_KINDS),
        label: z.string().optional(),
        evidenceVersionIds: z.array(z.string()).optional(),
      })).optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        kind: { type: "string", enum: [...INF_KINDS] },
        title: { type: "string" },
        summary: { type: "string" },
        lifecycle: { type: "string", enum: [...LIFECYCLES] },
        slotKey: { type: "string" },
        scopeDomain: { type: "string" },
        eventAt: { type: "string" },
        confidence: { type: "number" },
        ownerPrincipal: { type: "string" },
        anchorRefs: { type: "array", items: { type: "object" } },
        evidenceVersionIds: { type: "array", items: { type: "string" }, minItems: 1 },
        humanEditConflictNote: { type: "string" },
        edges: { type: "array", items: { type: "object" } },
      },
      required: ["kind", "title", "summary", "eventAt", "confidence", "anchorRefs", "evidenceVersionIds"],
    },
  },
  loom_propose_user_rule: {
    name: "loom_propose_user_rule",
    title: "Propose Bucketed User Rule",
    description: "Propose or reinforce an AI-learned bucketed rule (audience x channel x docKind). Cannot modify human_authored rules; hard rules start disabled awaiting human confirmation.",
    zodShape: {
      strength: z.enum(RULE_STRENGTHS),
      audience: z.string(),
      channel: z.string(),
      docKind: z.string(),
      statement: z.string(),
      sourceDocId: z.string().optional(),
      sourceAnchorId: z.string().optional(),
      evidenceVersionIds: z.array(z.string()).min(1),
      factOnly: z.boolean().optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        strength: { type: "string", enum: [...RULE_STRENGTHS] },
        audience: { type: "string" },
        channel: { type: "string" },
        docKind: { type: "string" },
        statement: { type: "string" },
        sourceDocId: { type: "string" },
        sourceAnchorId: { type: "string" },
        evidenceVersionIds: { type: "array", items: { type: "string" }, minItems: 1 },
        factOnly: { type: "boolean" },
      },
      required: ["strength", "audience", "channel", "docKind", "statement", "evidenceVersionIds"],
    },
  },
  loom_learn_owner_alias: {
    name: "loom_learn_owner_alias",
    title: "Learn Verified Owner Alias",
    description:
      "Append a verified owner nickname, flower name, work email, or handle to selfAnchor.ownerAliases when multi-source evidence clearly proves it refers to the owner themselves.",
    zodShape: {
      alias: z.string().min(2).max(40),
      evidenceSummary: z.string().optional(),
    },
    jsonSchema: {
      type: "object",
      required: ["alias"],
      properties: {
        alias: { type: "string" },
        evidenceSummary: { type: "string" },
      },
    },
  },
  loom_consolidate_loom: {
    name: "loom_consolidate_loom",
    title: "Run Slow Gardener Consolidation",
    description: "Execute dormancy cooling (>45d), optional doc merges with edge repointing, dynamic cluster rebuild, and safe cold eviction (protecting active-action docs).",
    zodShape: {
      allowColdEviction: z.boolean().optional(),
      dormantDays: z.number().int().min(1).max(365).optional(),
      merges: z.array(z.object({
        sourceDocIds: z.array(z.string()),
        targetDocId: z.string(),
        mergedTitle: z.string().optional(),
        mergedBody: z.string(),
        mergedSummary: z.string(),
      })).optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        allowColdEviction: { type: "boolean" },
        dormantDays: { type: "integer" },
        merges: { type: "array", items: { type: "object" } },
      },
    },
  },
  loom_submit_action: {
    name: "loom_submit_action",
    title: "Submit Decision Proposal, Pre-built Draft, Execution Plan, or Todo",
    description:
      "Submit a high-signal decision, lightweight pre-built draft (message/email/single short text/patch_file), structured execution plan (code, PPT/Word/Excel/PDF, images, >=2 files, or heavy docs), or manual todo into the foreground Todo Hub.",
    zodShape: {
      actionKind: z.enum(ACTION_KINDS),
      domainScope: z.enum(["work", "personal"]).optional(),
      title: z.string(),
      shortLabel: z.string().optional(),
      ownerPrincipal: z.string(),
      reasoningView: z.object({
        origin: z.string(),
        goal: z.string(),
        considerations: z.string(),
        appliedRules: z.array(z.string()),
        risks: z.array(z.string()),
        simulationCheck: z.string(),
        humanEditConflictNotes: z.array(z.string()).optional(),
      }),
      compiledAnchorIds: z.array(z.string()),
      compiledInferenceIds: z.array(z.string()),
      compiledRuleIds: z.array(z.string()).optional(),
      evidenceVersionIds: z.array(z.string()).min(1),
      conflictSlotKey: z.string().optional(),
      threadKey: z.string().optional(),
      threadLastActorIsOwner: z.boolean().optional(),
      fingerprint: z.string(),
      aiDraftText: z.string().optional(),
      dispatchPreview: z
        .object({
          adapterKind: z.enum(["local_workspace", "generic_mcp", "declared_cli", "native_channel", "manual_copy"]),
          channelLabel: z.string(),
          targetLabel: z.string(),
          actionName: z.string(),
          payload: z.record(z.string(), z.unknown()),
          readableFields: z.array(z.object({ label: z.string(), value: z.string() })),
          pluginId: z.string().optional(),
          serverName: z.string().optional(),
          toolName: z.string().optional(),
        })
        .optional(),
      executionPlan: z
        .object({
          category: z.enum(["code", "office", "document", "media", "multi_step"]),
          summary: z.string(),
          deliverables: z.array(
            z.object({
              path: z.string(),
              description: z.string(),
              format: z.string().optional(),
            })
          ),
          steps: z.array(z.string()),
          expectedTools: z.array(z.string()).optional(),
          acceptanceCriteria: z.array(z.string()).optional(),
          followUpHint: z
            .object({
              channelLabel: z.string().optional(),
              targetLabel: z.string().optional(),
            })
            .nullable()
            .optional(),
        })
        .optional(),
      decisionOptions: z.array(z.object({
        optionId: z.string(),
        label: z.string(),
        quote: z.string(),
        sourceLabel: z.string(),
        evidenceVersionId: z.string().optional(),
      })).optional(),
    },
    jsonSchema: {
      type: "object",
      properties: {
        actionKind: { type: "string", enum: [...ACTION_KINDS] },
        domainScope: { type: "string", enum: ["work", "personal"] },
        title: { type: "string" },
        shortLabel: { type: "string" },
        ownerPrincipal: { type: "string" },
        reasoningView: { type: "object" },
        compiledAnchorIds: { type: "array", items: { type: "string" } },
        compiledInferenceIds: { type: "array", items: { type: "string" } },
        compiledRuleIds: { type: "array", items: { type: "string" } },
        evidenceVersionIds: { type: "array", items: { type: "string" }, minItems: 1 },
        conflictSlotKey: { type: "string" },
        threadKey: { type: "string" },
        threadLastActorIsOwner: { type: "boolean" },
        fingerprint: { type: "string" },
        aiDraftText: { type: "string" },
        dispatchPreview: { type: "object" },
        executionPlan: { type: "object" },
        decisionOptions: { type: "array", items: { type: "object" } },
      },
      required: ["actionKind", "title", "ownerPrincipal", "reasoningView", "compiledAnchorIds", "compiledInferenceIds", "evidenceVersionIds", "fingerprint"],
    },
  },
};

function stripSchemaMeta(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripSchemaMeta);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$schema" || k === "additionalProperties") continue;
    out[k] = stripSchemaMeta(v);
  }
  return out;
}

// Keep Direct API JSON schemas 100% in sync with Zod shapes (including all nested objects).
for (const spec of Object.values(LOOM_TOOL_SPECS)) {
  try {
    const generated = stripSchemaMeta(
      z.toJSONSchema(z.object(spec.zodShape), { unrepresentable: "any" })
    );
    if (generated && typeof generated === "object") {
      spec.jsonSchema = generated as Record<string, unknown>;
    }
  } catch {
    // Keep handwritten fallback jsonSchema if conversion ever fails
  }
}

export interface LoomPhaseExecutionContext {
  phase: LoomPhase;
  allowExplicitChatWrites?: boolean;
  forcedIsolationKey?: string;
  cycleRunId?: string;
}

/**
 * Unified phase-scoped primitive executor shared 100% by workspace-mcp (ACP CLI)
 * and Direct API workspace-tools.
 */
export function executeLoomPrimitive(
  kernel: LoomKernel,
  toolName: string,
  args: Record<string, unknown>,
  ctx: LoomPhaseExecutionContext
): unknown {
  if (!isToolAllowedInPhase(ctx.phase, toolName, { allowExplicitChatWrites: ctx.allowExplicitChatWrites })) {
    throw new LoomGuardrailError(
      "PHASE_TOOL_FORBIDDEN",
      `当前 CoALA 阶段（${ctx.phase}）禁止调用原语 ${toolName}，请遵守阶段化最小权限边界`
    );
  }

  const spec = LOOM_TOOL_SPECS[toolName];
  let validatedArgs = args;
  if (spec) {
    const parsed = z.object(spec.zodShape).passthrough().safeParse(args);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .slice(0, 4)
        .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
        .join("; ");
      throw new LoomGuardrailError("INVALID_TOOL_ARGS", `工具 ${toolName} 参数校验失败：${detail}`);
    }
    validatedArgs = parsed.data as Record<string, unknown>;
  }

  return journalCycleWrite(kernel, toolName, validatedArgs, ctx, (effectiveArgs) =>
    runAllowedPrimitive(kernel, toolName, effectiveArgs, ctx)
  );
}

function runAllowedPrimitive(
  kernel: LoomKernel, toolName: string, args: Record<string, unknown>, ctx: LoomPhaseExecutionContext
): unknown {
  switch (toolName) {
    case "loom_sense_delta":
      return kernel.senseDelta([]);
    case "loom_list_clusters":
      return {
        ownerBlock: kernel.getSelfAnchor(),
        clusters: kernel.listClusters(),
        docCount: kernel.countDocs(),
      };
    case "loom_search_docs":
      return {
        ownerBlock: kernel.getSelfAnchor(),
        hits: kernel.searchDocs({
          query: typeof args.query === "string" ? args.query : undefined,
          role: typeof args.role === "string" ? (args.role as LoomDocRole) : undefined,
          lifecycle: typeof args.lifecycle === "string" ? (args.lifecycle as LoomLifecycle) : undefined,
          includeCold: args.includeCold === true,
          limit: typeof args.limit === "number" ? args.limit : undefined,
        }),
      };
    case "loom_read_doc": {
      const layer = args.layer === "body" || args.layer === "full" ? args.layer : "semantic";
      const doc = kernel.readDoc(String(args.docIdOrSlug ?? ""), layer);
      if (!doc) return { found: false };
      return { found: true, doc };
    }
    case "loom_list_doc_links":
      return {
        links: kernel.listDocLinks({
          docIds: Array.isArray(args.docIds) ? args.docIds.map(String) : undefined,
        }),
      };
    case "loom_traverse_inferences":
      return kernel.traverseInferences({
        seedIds: Array.isArray(args.seedIds) ? args.seedIds.map(String) : undefined,
        slotKey: typeof args.slotKey === "string" ? args.slotKey : undefined,
        hops: args.hops === 2 ? 2 : 1,
      });
    case "loom_get_user_context":
      return kernel.getUserContext({
        audience: typeof args.audience === "string" ? args.audience : undefined,
        channel: typeof args.channel === "string" ? args.channel : undefined,
        docKind: typeof args.docKind === "string" ? args.docKind : undefined,
      });
    case "loom_read_evidence":
      return {
        evidence: kernel.readEvidence(Array.isArray(args.versionIds) ? args.versionIds.map(String) : []),
      };
    case "loom_record_evidence":
      return kernel.recordEvidence({
        sourceKind: String(args.sourceKind) as Parameters<LoomKernel["recordEvidence"]>[0]["sourceKind"],
        sourceLocator: String(args.sourceLocator ?? ""),
        channelId: String(args.channelId ?? ""),
        isolationKey: ctx.forcedIsolationKey || String(args.isolationKey ?? ""),
        eventAt: String(args.eventAt ?? new Date().toISOString()),
        actorPrincipal: typeof args.actorPrincipal === "string" ? args.actorPrincipal : null,
        isOwnerAction: args.isOwnerAction === true,
        excerpt: String(args.excerpt ?? ""),
      });
    case "loom_upsert_doc": {
      const targetDocId = typeof args.docId === "string" ? args.docId.trim() : undefined;
      const baseBodyHash = typeof args.baseBodyHash === "string" ? args.baseBodyHash.trim() : undefined;
      const proposedBody = String(args.body ?? "");
      // Anti-blind-overwrite guard for LLM tool calls: if updating an existing multi-section doc
      // without baseBodyHash and dropping >50% of existing sections + >40% of its body, require reading full doc first.
      if (targetDocId && !baseBodyHash) {
        const existing = kernel.readDoc(targetDocId, "full");
        if (existing && existing.semantics.sectionAnchors.length >= 2 && existing.body.length >= 100) {
          const parsedNext = parseMarkdownSections(targetDocId, proposedBody, String(args.title ?? existing.index.title));
          const nextHeadings = new Set(parsedNext.sections.map((s) => s.sectionHeading.trim().toLowerCase()));
          const keptSections = existing.semantics.sectionAnchors.filter((a) =>
            nextHeadings.has(a.sectionHeading.trim().toLowerCase())
          ).length;
          const droppedMajority = keptSections / existing.semantics.sectionAnchors.length < 0.5;
          const shrankHeavily = proposedBody.trim().length < existing.body.length * 0.6;
          if (droppedMajority && shrankHeavily) {
            throw new LoomGuardrailError(
              "READ_BEFORE_OVERWRITE_REQUIRED",
              `防盲写覆盖拦截：更新已有文档《${existing.index.title}》（${existing.semantics.sectionAnchors.length} 段 / ${existing.body.length} 字）前，请先调用 loom_read_doc("${targetDocId}", "full") 读取完整正文并传入 baseBodyHash="${existing.index.bodyHash}"，融合更新以避免误删历史沉淀`
            );
          }
        }
      }
      const upserted = kernel.upsertDoc({
        docId: targetDocId,
        slug: typeof args.slug === "string" ? args.slug : undefined,
        title: String(args.title ?? ""),
        role: String(args.role ?? "matter") as LoomDocRole,
        lifecycle: typeof args.lifecycle === "string" ? (args.lifecycle as LoomLifecycle) : undefined,
        temperature: typeof args.temperature === "string" ? (args.temperature as LoomTemperature) : undefined,
        cadence: typeof args.cadence === "string" ? (args.cadence as LoomDocCadence) : undefined,
        rhythm: args.rhythm && typeof args.rhythm === "object" ? (args.rhythm as LoomDocRhythm) : args.rhythm === null ? null : undefined,
        sensitivity:
          args.sensitivity === "confidential" || args.sensitivity === "internal" || args.sensitivity === "public"
            ? args.sensitivity
            : undefined,
        body: proposedBody,
        semanticSummary: String(args.semanticSummary ?? ""),
        tags: Array.isArray(args.tags) ? args.tags.map(String) : undefined,
        entityKeys: Array.isArray(args.entityKeys) ? args.entityKeys.map(String) : undefined,
        eventAt: String(args.eventAt ?? new Date().toISOString()),
        evidenceVersionIds: Array.isArray(args.evidenceVersionIds) ? args.evidenceVersionIds.map(String) : [],
        baseBodyHash,
        isolationKey: ctx.forcedIsolationKey,
      });
      kernel.recordActivity({
        cycleRunId: ctx.cycleRunId ?? null,
        triggerSource: ctx.phase,
        kind: "doc_upserted",
        title: `${upserted.created ? "新建" : "更新"}脉络《${upserted.doc.index.title}》`,
        detail: upserted.doc.semantics.semanticSummary.slice(0, 120),
        docId: upserted.doc.index.docId,
      });
      return upserted;
    }
    case "loom_link_docs": {
      const link = kernel.upsertDocLink({
        sourceDocId: String(args.sourceDocId ?? ""),
        targetDocId: String(args.targetDocId ?? ""),
        linkKind: String(args.linkKind ?? "informs") as LoomDocLinkKind,
        label: typeof args.label === "string" ? args.label : undefined,
        strength: typeof args.strength === "number" ? args.strength : undefined,
        evidenceVersionIds: Array.isArray(args.evidenceVersionIds) ? args.evidenceVersionIds.map(String) : undefined,
      });
      const srcTitle = kernel.readDoc(link.sourceDocId, "semantic")?.index.title ?? link.sourceDocId;
      const dstTitle = kernel.readDoc(link.targetDocId, "semantic")?.index.title ?? link.targetDocId;
      kernel.recordActivity({
        cycleRunId: ctx.cycleRunId ?? null,
        triggerSource: ctx.phase,
        kind: "link_created",
        title: `建立线索关联：《${srcTitle}》→《${dstTitle}》`,
        detail: link.label || link.linkKind,
        docId: link.sourceDocId,
      });
      return link;
    }
    case "loom_unlink_docs": {
      const unlinked = kernel.unlinkDocs({
        linkId: typeof args.linkId === "string" ? args.linkId : undefined,
        sourceDocId: typeof args.sourceDocId === "string" ? args.sourceDocId : undefined,
        targetDocId: typeof args.targetDocId === "string" ? args.targetDocId : undefined,
        linkKind: typeof args.linkKind === "string" ? (args.linkKind as LoomDocLinkKind) : undefined,
      });
      if (unlinked.removedCount > 0) {
        kernel.recordActivity({
          cycleRunId: ctx.cycleRunId ?? null,
          triggerSource: ctx.phase,
          kind: "link_removed",
          title: `剪除过时线索边（${unlinked.removedCount} 条）`,
          detail: unlinked.removedLinkIds.join(", "),
        });
      }
      return unlinked;
    }
    case "loom_upsert_inference":
      return kernel.upsertInference({
        id: typeof args.id === "string" ? args.id : undefined,
        kind: String(args.kind ?? "conclusion") as LoomInferenceKind,
        title: String(args.title ?? ""),
        summary: String(args.summary ?? ""),
        lifecycle: typeof args.lifecycle === "string" ? (args.lifecycle as LoomLifecycle) : undefined,
        slotKey: typeof args.slotKey === "string" ? args.slotKey : null,
        scopeDomain: typeof args.scopeDomain === "string" ? args.scopeDomain : null,
        eventAt: String(args.eventAt ?? new Date().toISOString()),
        confidence: typeof args.confidence === "number" ? args.confidence : 0.7,
        ownerPrincipal: typeof args.ownerPrincipal === "string" ? args.ownerPrincipal : null,
        anchorRefs: Array.isArray(args.anchorRefs) ? (args.anchorRefs as Parameters<LoomKernel["upsertInference"]>[0]["anchorRefs"]) : [],
        evidenceVersionIds: Array.isArray(args.evidenceVersionIds) ? args.evidenceVersionIds.map(String) : [],
        humanEditConflictNote: typeof args.humanEditConflictNote === "string" ? args.humanEditConflictNote : null,
        edges: Array.isArray(args.edges) ? (args.edges as Parameters<LoomKernel["upsertInference"]>[0]["edges"]) : undefined,
      });
    case "loom_propose_user_rule": {
      const proposed = kernel.proposeUserRule({
        strength: (args.strength === "hard" ? "hard" : "soft") as LoomRuleStrength,
        audience: String(args.audience ?? "通用"),
        channel: String(args.channel ?? "all"),
        docKind: String(args.docKind ?? "all"),
        statement: String(args.statement ?? ""),
        sourceDocId: typeof args.sourceDocId === "string" ? args.sourceDocId : null,
        sourceAnchorId: typeof args.sourceAnchorId === "string" ? args.sourceAnchorId : null,
        evidenceVersionIds: Array.isArray(args.evidenceVersionIds) ? args.evidenceVersionIds.map(String) : [],
        factOnly: args.factOnly === true,
      });
      if (proposed.rule) {
        kernel.recordActivity({
          cycleRunId: ctx.cycleRunId ?? null,
          triggerSource: ctx.phase,
          kind: "rule_proposed",
          title: `归纳新偏好规则（${proposed.rule.enabled ? "已生效" : "待确认"}）`,
          detail: proposed.rule.statement.slice(0, 140),
          docId: proposed.rule.sourceDocId ?? null,
        });
      }
      return proposed;
    }
    case "loom_learn_owner_alias":
      return kernel.learnOwnerAlias(
        String(args.alias ?? ""),
        typeof args.evidenceSummary === "string" ? args.evidenceSummary : undefined
      );
    case "loom_consolidate_loom":
      return kernel.consolidateLoom({
        allowColdEviction: args.allowColdEviction === true,
        dormantDays: typeof args.dormantDays === "number" ? args.dormantDays : undefined,
        merges: Array.isArray(args.merges) ? (args.merges as LoomConsolidateOptions["merges"]) : undefined,
      });
    case "loom_submit_action":
      return kernel.submitAction({
        actionKind: String(args.actionKind ?? "todo") as LoomActionKind,
        domainScope: args.domainScope === "personal" ? "personal" : args.domainScope === "work" ? "work" : undefined,
        title: String(args.title ?? ""),
        shortLabel: typeof args.shortLabel === "string" ? args.shortLabel : undefined,
        ownerPrincipal: String(args.ownerPrincipal ?? kernel.getSelfAnchor()?.ownerPrincipal ?? "owner"),
        reasoningView: args.reasoningView as Parameters<LoomKernel["submitAction"]>[0]["reasoningView"],
        compiledAnchorIds: Array.isArray(args.compiledAnchorIds) ? args.compiledAnchorIds.map(String) : [],
        compiledInferenceIds: Array.isArray(args.compiledInferenceIds) ? args.compiledInferenceIds.map(String) : [],
        compiledRuleIds: Array.isArray(args.compiledRuleIds) ? args.compiledRuleIds.map(String) : undefined,
        evidenceVersionIds: Array.isArray(args.evidenceVersionIds) ? args.evidenceVersionIds.map(String) : [],
        conflictSlotKey: typeof args.conflictSlotKey === "string" ? args.conflictSlotKey : null,
        threadKey: typeof args.threadKey === "string" ? args.threadKey : null,
        threadLastActorIsOwner: args.threadLastActorIsOwner === true,
        fingerprint: String(args.fingerprint ?? ""),
        aiDraftText: typeof args.aiDraftText === "string" ? args.aiDraftText : null,
        dispatchPreview:
          args.dispatchPreview && typeof args.dispatchPreview === "object"
            ? (args.dispatchPreview as Parameters<LoomKernel["submitAction"]>[0]["dispatchPreview"])
            : null,
        executionPlan:
          args.executionPlan && typeof args.executionPlan === "object"
            ? (args.executionPlan as Parameters<LoomKernel["submitAction"]>[0]["executionPlan"])
            : null,
        decisionOptions: Array.isArray(args.decisionOptions) ? (args.decisionOptions as Parameters<LoomKernel["submitAction"]>[0]["decisionOptions"]) : undefined,
        cycleRunId: ctx.cycleRunId,
      });
    default:
      throw new LoomGuardrailError("UNKNOWN_TOOL", `未知脉络原语：${toolName}`);
  }
}
