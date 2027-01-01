import { z } from "zod";
import { LoomError, toStandardToolJsonSchema } from "../ldce/Index.js";
import { memoryOpWireSchema } from "../memory/Index.js";
import type { Principal } from "../storage/Index.js";
import type { McpToolDefinition } from "./McpProtocol.js";

const namespaceFieldSchema = z.string().trim().min(1).max(256).optional();

export const ingestEventItemSchema = z.object({
  sourceId: z.string().trim().min(1).max(256),
  category: z.string().trim().min(1).max(64).optional(),
  accessTier: z.enum(["full", "local_only"]).optional(),
  projectScopeId: z.string().max(256).nullable().optional(),
  externalObject: z.string().trim().min(1).max(512),
  versionStamp: z.string().trim().min(1).max(256).optional(),
  originClass: z.enum(["owner", "direct", "group_or_cc", "system"]).optional(),
  channelKind: z.enum(["human", "system_notice", "bulk_marketing"]).optional(),
  actorId: z.string().max(256).optional(),
  actorName: z.string().max(256).optional(),
  recipientScope: z.string().max(256).optional(),
  threadKey: z.string().max(256).optional(),
  title: z.string().max(512).optional(),
  locator: z.string().max(1024).optional(),
  text: z.string().min(1).max(100_000),
  metadata: z.record(z.string(), z.unknown()).optional(),
  occurredAt: z.union([z.number().int(), z.string().min(1)]).optional(),
  observedAt: z.union([z.number().int(), z.string().min(1)]).optional(),
});

export const ingestArgsSchema = z.object({
  namespace: namespaceFieldSchema,
  events: z.array(ingestEventItemSchema).min(1).max(50),
  extract: z.boolean().optional(),
  principalTurnText: z.string().max(16_000).optional(),
});

export const commitVerifiedFactsArgsSchema = z.object({
  namespace: namespaceFieldSchema,
  originalIds: z.array(z.string().trim().min(1).max(256)).min(1).max(32),
  previousFactIds: z.array(z.string().trim().min(1).max(256)).max(32).optional(),
  memoryOps: z.array(memoryOpWireSchema).min(1).max(32),
  markProcessed: z.boolean().optional(),
});

export const searchArgsSchema = z.object({
  namespace: namespaceFieldSchema,
  query: z.string().trim().min(1).max(1000),
  limit: z.number().int().min(1).max(50).optional(),
  includeRelated: z.boolean().optional(),
  history: z.boolean().optional(),
  sourceIds: z.array(z.string().min(1).max(256)).max(32).optional(),
  projectId: z.string().min(1).max(256).optional(),
  atIso: z.string().min(1).max(64).optional(),
  knownAtIso: z.string().min(1).max(64).optional(),
});

export const compileContextArgsSchema = z.object({
  namespace: namespaceFieldSchema,
  query: z.string().max(1000).default(""),
  targets: z.array(z.string().min(1).max(256)).max(32).optional(),
  sourceIds: z.array(z.string().min(1).max(256)).max(32).optional(),
  projectId: z.string().min(1).max(256).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  maxFactChars: z.number().int().min(200).max(64_000).optional(),
  maxOriginalChars: z.number().int().min(100).max(16_000).optional(),
  includeRelated: z.boolean().optional(),
  atIso: z.string().min(1).max(64).optional(),
  knownAtIso: z.string().min(1).max(64).optional(),
  locale: z.enum(["en", "zh-CN"]).optional(),
});

export const readOriginalArgsSchema = z.object({
  namespace: namespaceFieldSchema,
  originalId: z.string().trim().min(1).max(256),
  offset: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().min(100).max(16_000).optional(),
});

export const correctFactArgsSchema = z.object({
  namespace: namespaceFieldSchema,
  factId: z.string().trim().min(1).max(256),
  narrative: z.string().trim().min(1).max(3000),
  validFromIso: z.string().min(1).max(64).optional(),
  title: z.string().max(512).optional(),
});

export const deliveryStatusArgsSchema = z.object({
  namespace: namespaceFieldSchema,
  ticket: z.string().trim().min(1).max(128).optional(),
  status: z
    .enum([
      "authorized",
      "attempting",
      "verified",
      "accepted",
      "revoked",
      "expired",
      "unknown",
      "changed",
      "rejected",
    ])
    .optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export function buildMcpToolDefinitions(includeDeliveryStatus: boolean): McpToolDefinition[] {
  const defs: McpToolDefinition[] = [
    {
      name: "loomer_ingest",
      description:
        "Ingest raw events/messages into Loomer bi-temporal memory. Automatically runs verified fact extraction when a server ModelDriver is configured, or stores originals cleanly for follow-up via loomer_commit_verified_facts.",
      inputSchema: toStandardToolJsonSchema(ingestArgsSchema),
    },
    {
      name: "loomer_commit_verified_facts",
      description:
        "Deterministically verify host-agent proposed bi-temporal memoryOps and verbatim quotes against stored originals (O1..On or literal originalIds) and commit only verified facts without requiring a server-side LLM API key.",
      inputSchema: toStandardToolJsonSchema(commitVerifiedFactsArgsSchema),
    },
    {
      name: "loomer_search",
      description:
        "Run hybrid BM25 + 1-hop graph search over bi-temporal facts and originals within the authorized namespace and privacy boundary.",
      inputSchema: toStandardToolJsonSchema(searchArgsSchema),
    },
    {
      name: "loomer_compile_context",
      description:
        "Compile privacy-filtered bi-temporal facts, source coverage, and prompt-injection-isolated <untrusted_evidence> / <untrusted_external_originals> data-plane blocks with external taint reporting.",
      inputSchema: toStandardToolJsonSchema(compileContextArgsSchema),
    },
    {
      name: "loomer_read_original",
      description:
        "Read a paginated excerpt of a stored original by originalId if permitted by namespace and privacy scope.",
      inputSchema: toStandardToolJsonSchema(readOriginalArgsSchema),
    },
    {
      name: "loomer_correct_fact",
      description:
        "Apply an authoritative Principal correction superseding an active visible fact in the authorized namespace.",
      inputSchema: toStandardToolJsonSchema(correctFactArgsSchema),
    },
  ];
  if (includeDeliveryStatus) {
    defs.push({
      name: "loomer_delivery_status",
      description: "Inspect recent safe action ledger delivery receipts from the attached ActionJournal.",
      inputSchema: toStandardToolJsonSchema(deliveryStatusArgsSchema),
    });
  }
  return defs;
}

export function normalizeMcpPrincipal(input?: Principal | string): Principal | undefined {
  if (!input) return undefined;
  if (typeof input === "string") {
    const trimmed = input.trim();
    return trimmed ? { id: trimmed, displayName: trimmed } : undefined;
  }
  return input;
}

export function parseMcpTimestamp(value: number | string | undefined, fieldName: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new LoomError("INVALID_INPUT", `Invalid integer timestamp for ${fieldName}`);
    }
    return value;
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new LoomError("INVALID_INPUT", `Invalid ISO timestamp for ${fieldName}: "${value}"`);
  }
  return parsed;
}

export function formatZodValidationIssues(err: z.ZodError): string {
  return err.issues
    .slice(0, 4)
    .map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
    .join("; ");
}
