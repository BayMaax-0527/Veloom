import { createHash } from "node:crypto";
import type { z } from "zod";
import type { CompiledOutputContract } from "./JsonSchemaTargets.js";

export type LoomErrorCode =
  | "ASSERTION_FAILED"
  | "NOT_FOUND"
  | "INVALID_TIMESTAMP"
  | "MODEL_NOT_ALLOWED"
  | "MODEL_REFUSAL"
  | "CONTEXT_OVERFLOW"
  | "INVALID_INPUT"
  | "HTTP_ERROR"
  | "REDIRECT_REJECTED"
  | "NETWORK_ERROR"
  | "STREAM_ERROR"
  | "TIMEOUT"
  | "REPLY_TOO_LARGE"
  | "INVALID_JSON"
  | "CLI_ERROR"
  | "SIGNATURE_FAILED";

export class LoomError extends Error {
  readonly code: LoomErrorCode | (string & {});
  readonly details?: Record<string, unknown>;

  constructor(
    code: LoomErrorCode | (string & {}),
    message: string,
    options?: { cause?: unknown; details?: Record<string, unknown> }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "LoomError";
    this.code = code;
    if (options?.details !== undefined) this.details = options.details;
  }
}

export class ModelRefusalError extends LoomError {
  readonly retryable = false;
  readonly refusal: string;
  readonly model: string;
  readonly contractId?: string;

  constructor(refusal: string, options: { model: string; contractId?: string } = { model: "" }) {
    const trimmed = refusal.trim().slice(0, 300);
    super("MODEL_REFUSAL", trimmed ? `Model refused response: ${trimmed}` : "Model refused response");
    this.name = "ModelRefusalError";
    this.refusal = trimmed;
    this.model = options.model;
    this.contractId = options.contractId;
  }
}

export type RequestStage = "S1" | "S2" | "S3" | "S4" | (string & {});

export interface Request {
  source?: string;
  stage: RequestStage;
  system: string;
  input: string;
  hash: string;
  outputContract?: CompiledOutputContract;
}

export interface ModelResponse {
  text: string;
  reported: string;
  rejected?: string;
  tokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  thoughtTokens?: number;
}

/**
 * Domain-neutral model allow/deny policy hook.
 * By default all non-empty model identifiers are permitted; host applications
 * can inject custom compliance policies without modifying `@loomer/core`.
 */
export interface ModelPolicyHook {
  readonly isModelAllowed?: (modelId: string) => boolean;
  readonly blockedReason?: string | ((modelId: string) => string);
}

export const DEFAULT_MODEL_POLICY_HOOK: ModelPolicyHook = Object.freeze({
  isModelAllowed: () => true,
});

export function isModelAllowedByPolicy(modelId: string, policy?: ModelPolicyHook): boolean {
  const clean = modelId.trim();
  if (!clean) return false;
  if (!policy?.isModelAllowed) return true;
  return policy.isModelAllowed(clean);
}

export function assertModelAllowed(modelId: string, policy?: ModelPolicyHook): void {
  if (isModelAllowedByPolicy(modelId, policy)) return;
  const reason =
    typeof policy?.blockedReason === "function"
      ? policy.blockedReason(modelId)
      : (policy?.blockedReason ?? `Model "${modelId}" is disallowed by active model policy`);
  throw new LoomError("MODEL_NOT_ALLOWED", reason, { details: { modelId } });
}

function canonicalReplacer(_field: string, value: unknown): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((k) => [k, record[k]])
  );
}

export function hash(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts, canonicalReplacer)).digest("hex");
}

export function key(...parts: unknown[]): string {
  return hash(...parts).slice(0, 32);
}

export function iso(timestampMs: number): string {
  return new Date(timestampMs).toISOString();
}

export function date(input: string): number {
  const value = Date.parse(input);
  if (!Number.isFinite(value)) {
    throw new LoomError("INVALID_TIMESTAMP", `Invalid timestamp: "${input}"`);
  }
  return value;
}

export function check(
  condition: unknown,
  reason: string,
  code: LoomErrorCode | (string & {}) = "ASSERTION_FAILED"
): asserts condition {
  if (!condition) throw new LoomError(code, reason);
}

export function requireItem<T>(
  item: T | undefined | null,
  error = "Required item is missing",
  code: LoomErrorCode | (string & {}) = "NOT_FOUND"
): T {
  check(item != null, error, code);
  return item;
}

export function unique<T>(list: readonly T[]): T[] {
  return [...new Set(list)];
}

const HIGH_THOUGHT_LEVEL_RE = /^(?:high|max|xhigh|extra[_-]?high|very[_-]?high|extended)$/i;

export function isHighThoughtLevel(level?: string | null): boolean {
  if (!level) return false;
  return HIGH_THOUGHT_LEVEL_RE.test(level.trim());
}

const MODEL_DOWNGRADE_TOKEN_RE =
  /(?:^|[-_.:@/])(?:mini|nano|micro|lite|light|flash|haiku|small|tiny|air|fast|turbo|instant|distill|free)(?:$|[-_.:@/\d])/i;
const OPAQUE_ROUTING_ID_RE =
  /^(?:ep-(?:20\d{6}|m-[a-z0-9]+|[a-z0-9]{6,})[-a-z0-9_]*|(?:deployment|endpoint|route|alias)[:_-][a-z0-9._-]+)$/i;
const REVERSE_SNAPSHOT_SUFFIX_RE =
  /^(?:-(?:20\d{2}-?\d{2}-?\d{2}|\d{4,8}|v\d+(?:-\d+)*|latest)|[:@][a-z0-9._-]{1,48})+$/i;
const INVALID_REPORTED_MODEL_RE = /^(?:unknown|none|null|undefined|error|unavailable)$/i;

function normalizeModelIdentifier(value: string): string {
  return value
    .replace(/^(?:[a-z0-9._-]+\/)+/i, "")
    .replace(/^(?:(?:us|eu|ap|global)\.)?(?:amazon|meta|mistral|cohere|deepseek|google|openai)\./i, "")
    .replace(/(\d)\.(\d)/g, "$1-$2");
}

function canonicalizeModelIdentity(value: string): string {
  if (/^deepseek-v3(?:-\d+)*(?=$|[-_.:@/])/i.test(value)) {
    return value.replace(/^deepseek-v3(?:-\d+)*/i, "deepseek-chat");
  }
  if (/^deepseek-r1(?:-\d+)*(?=$|[-_.:@/])/i.test(value) && !MODEL_DOWNGRADE_TOKEN_RE.test(value)) {
    return value.replace(/^deepseek-r1(?:-\d+)*/i, "deepseek-reasoner");
  }
  return value;
}

function isUsableReportedModel(repRaw: string): boolean {
  return !INVALID_REPORTED_MODEL_RE.test(repRaw) && !/(?:^|[:/])unreported$/i.test(repRaw);
}

/**
 * Verifies that a gateway-reported model name legitimately matches the requested model,
 * enforcing any host-supplied `ModelPolicyHook` and rejecting silent downgrade substitutions
 * (such as `gpt-4o-mini` returned for `gpt-4o`).
 */
export function matchesReportedModel(requested: string, reported: string, policy?: ModelPolicyHook): boolean {
  const reqRaw = requested.trim().toLowerCase();
  const repRaw = reported.trim().toLowerCase();
  if (!reqRaw || !repRaw) return false;
  if (!isModelAllowedByPolicy(reqRaw, policy) || !isModelAllowedByPolicy(repRaw, policy)) {
    return false;
  }
  if (reqRaw === "default" || reqRaw === "auto") {
    return isUsableReportedModel(repRaw);
  }
  if (reqRaw === repRaw) return true;
  if (!isUsableReportedModel(repRaw)) return false;
  const req = normalizeModelIdentifier(reqRaw);
  const rep = normalizeModelIdentifier(repRaw);
  if (!req || !rep) return false;
  if (req === rep) return true;
  if (OPAQUE_ROUTING_ID_RE.test(reqRaw) || OPAQUE_ROUTING_ID_RE.test(req)) {
    return true;
  }
  const reqCanon = canonicalizeModelIdentity(req);
  const repCanon = canonicalizeModelIdentity(rep);
  if (reqCanon === repCanon) return true;
  if (repCanon.startsWith(reqCanon)) {
    const suffix = repCanon.slice(reqCanon.length);
    if (/^[-_.:@/]/.test(suffix) && !MODEL_DOWNGRADE_TOKEN_RE.test(suffix)) {
      return true;
    }
  }
  if (reqCanon.startsWith(repCanon)) {
    const reqSuffix = reqCanon.slice(repCanon.length);
    if (REVERSE_SNAPSHOT_SUFFIX_RE.test(reqSuffix)) {
      return true;
    }
  }
  return false;
}

export function isContextOverflowError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? "");
  if (!text) return false;
  return (
    /\bcontext_length_exceeded\b/i.test(text) ||
    /maximum context length/i.test(text) ||
    /prompt is too long/i.test(text) ||
    /input length and max_tokens exceed/i.test(text) ||
    /exceeds the maximum number of tokens/i.test(text) ||
    /input token count.*exceed/i.test(text) ||
    /request.*too large.*token/i.test(text) ||
    /context window.*exceed/i.test(text) ||
    /too many tokens/i.test(text)
  );
}

function sliceBalancedJsonContainer(input: string): string | null {
  const start = input.search(/[[{]/);
  if (start < 0) return null;
  const stack: string[] = [];
  let inString = false;
  let escaped = false;

  for (let i = start; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      stack.push(ch === "{" ? "}" : "]");
    } else if (ch === "}" || ch === "]") {
      const expected = stack.pop();
      if (ch !== expected) return null;
      if (stack.length === 0) return input.slice(start, i + 1);
    }
  }
  return null;
}

function stripTrailingCommasOutsideStrings(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < input.length && /\s/.test(input[j]!)) j += 1;
      if (input[j] === "}" || input[j] === "]") continue;
    }
    out += ch;
  }
  return out;
}

export type StructuredJsonResult<T> =
  { ok: true; value: T; repaired: boolean } | { ok: false; error: string };

export function extractStructuredJson<T = unknown>(
  rawText: string,
  options?: { schema?: z.ZodType<T> }
): StructuredJsonResult<T> {
  const cleaned = rawText.replace(/^\uFEFF/, "").trim();
  if (!cleaned) return { ok: false, error: "Empty model output; cannot parse JSON" };

  const candidates: Array<{ text: string; repaired: boolean }> = [{ text: cleaned, repaired: false }];
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    candidates.push({ text: fenced[1].trim(), repaired: true });
  }
  const balanced = sliceBalancedJsonContainer(cleaned);
  if (balanced && balanced !== cleaned) {
    candidates.push({ text: balanced, repaired: true });
  }

  let lastError = "Invalid JSON syntax";
  for (const cand of candidates) {
    const variants: Array<{ text: string; repaired: boolean }> = [
      cand,
      { text: stripTrailingCommasOutsideStrings(cand.text), repaired: true },
    ];
    for (const variant of variants) {
      try {
        const parsed: unknown = JSON.parse(variant.text);
        if (options?.schema) {
          const checked = options.schema.safeParse(parsed);
          if (!checked.success) {
            lastError = checked.error.issues[0]?.message ?? "JSON payload failed schema validation";
            continue;
          }
          return { ok: true, value: checked.data, repaired: variant.repaired };
        }
        return { ok: true, value: parsed as T, repaired: variant.repaired };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  return { ok: false, error: lastError };
}
