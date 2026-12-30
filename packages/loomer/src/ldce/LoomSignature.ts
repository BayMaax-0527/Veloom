import type { z } from "zod";
import {
  type CompiledOutputContract,
  compileOutputContract,
  parseWithCompiledSchema,
} from "./JsonSchemaTargets.js";
import {
  DEFAULT_DOMAIN_PRESET,
  DEFAULT_LOCALE,
  type DomainPresetId,
  getLocalePolicyPack,
  type LocaleCode,
  resolveSignatureKernel,
  type SignatureKernelId,
} from "./LocalePolicies.js";
import {
  assertModelAllowed,
  hash,
  type ModelPolicyHook,
  type ModelResponse,
  type Request,
} from "./Primitives.js";

export interface PolicyClause<TCtx> {
  /** Stable identifier for tracing and offline calibration. */
  readonly id: string;
  /** Predicate activating this clause only when relevant to `ctx`. */
  readonly when: (ctx: TCtx) => boolean;
  /** Irreducible domain rule (0 JSON syntax prose). */
  readonly rule: string | ((ctx: TCtx, locale: LocaleCode) => string);
}

export interface SignatureDiagnostic {
  readonly code: string;
  readonly path?: string;
  readonly message: string;
  readonly actual?: unknown;
}

export type SignatureVerifyResult<TOut> =
  | { ok: true; value: TOut }
  | { ok: false; diagnostics: SignatureDiagnostic[]; fatal?: boolean; error?: string };

export interface LoomSignature<TCtx, TWire = unknown, TOut = TWire> {
  readonly id: string;
  readonly stage: Request["stage"] | ((ctx: TCtx) => Request["stage"]);
  readonly kernel: SignatureKernelId;
  readonly complexReasoning: boolean;
  /**
   * Enable budget-guarded 1-shot diagnostic self-healing.
   * Security/audit gates MUST keep this `false` (default).
   */
  readonly retryable?: boolean;
  readonly defaultLocale?: LocaleCode;
  readonly defaultDomainPreset?: DomainPresetId;
  readonly wireSchema: z.ZodType<TWire> | ((ctx: TCtx) => z.ZodType<TWire>);
  readonly discriminantKeys?: readonly string[];
  readonly normalizeInbound?: (raw: unknown, ctx: TCtx) => unknown;
  readonly parseAndVerify?: (
    wire: TWire,
    ctx: TCtx
  ) => SignatureVerifyResult<TOut> | Promise<SignatureVerifyResult<TOut>>;
  readonly buildRepairInput?: (
    originalBody: unknown,
    diagnostics: readonly SignatureDiagnostic[],
    previousRaw: unknown,
    ctx: TCtx
  ) => unknown;
  readonly onRepairExhausted?: (
    diagnostics: readonly SignatureDiagnostic[],
    lastWire: TWire | undefined,
    ctx: TCtx
  ) => TOut | undefined;
  readonly policies?: readonly PolicyClause<TCtx>[];
}

export interface SignatureIO {
  now: number;
  /** Generalized authoritative principal identity (e.g. user, tech lead, tenant SOP). */
  principal?: string;
  /** Optional namespace isolation identifier (e.g. "work", "repo:payments", "tenant:acme"). */
  namespace?: string;
  /** Backward-compatible owner alias for personal-assistant hosts. */
  owner?: string;
  role?: string;
  rules?: string;
  locale?: LocaleCode;
  domainPreset?: DomainPresetId;
  modelId?: string;
  modelPolicyHook?: ModelPolicyHook;
  infer: (request: Request) => Promise<string | ModelResponse>;
  remainingCalls?: () => number;
  signal?: AbortSignal;
}

export interface CompileSignatureOptions {
  source?: string;
  stageOverride?: Request["stage"];
  omitOwnerContext?: boolean;
  omitPrincipalContext?: boolean;
  extraInstruction?: string;
  locale?: LocaleCode;
  domainPreset?: DomainPresetId;
  kernelOverride?: string;
}

export interface CompiledSignatureRequest<TWire> {
  request: Request;
  wireSchema: z.ZodType<TWire>;
  outputContract: CompiledOutputContract;
  activePolicyIds: string[];
  locale: LocaleCode;
  domainPreset: DomainPresetId;
}

export interface RunSignatureOptions extends CompileSignatureOptions {
  /** Minimum remaining calls that MUST be preserved (never spent on 1-shot repair). Default: 0. */
  reserve?: number;
  modelId?: string;
  modelPolicyHook?: ModelPolicyHook;
}

export interface RunSignatureResult<TOut> {
  value: TOut;
  rationale?: string;
  repaired: boolean;
  attempts: number;
  diagnostics: SignatureDiagnostic[];
  requestHash: string;
  schemaDigest: string;
  activePolicyIds: string[];
  locale: LocaleCode;
  domainPreset: DomainPresetId;
}

export class SignatureExecutionError extends Error {
  readonly signatureId: string;
  readonly diagnostics: readonly SignatureDiagnostic[];

  constructor(signatureId: string, message: string, diagnostics: readonly SignatureDiagnostic[] = []) {
    super(message);
    this.name = "SignatureExecutionError";
    this.signatureId = signatureId;
    this.diagnostics = diagnostics;
  }
}

const contractCache = new WeakMap<z.ZodType, Map<string, CompiledOutputContract>>();

function getCachedOutputContract(
  signatureId: string,
  wireSchema: z.ZodType,
  complexReasoning: boolean,
  discriminantKeys?: readonly string[]
): CompiledOutputContract {
  const cacheKey = `${signatureId}|${complexReasoning ? "1" : "0"}|${(discriminantKeys ?? []).join(",")}`;
  let byKey = contractCache.get(wireSchema);
  if (!byKey) {
    byKey = new Map();
    contractCache.set(wireSchema, byKey);
  }
  const hit = byKey.get(cacheKey);
  if (hit) return hit;
  const compiled = compileOutputContract(signatureId, wireSchema, {
    complexReasoning,
    discriminantKeys,
  });
  byKey.set(cacheKey, compiled);
  return compiled;
}

function formatLocalStamp(timestampMs: number): string {
  const offset = -new Date(timestampMs).getTimezoneOffset();
  const pad2 = (v: number) => String(Math.floor(v)).padStart(2, "0");
  return (
    new Date(timestampMs + offset * 60000).toISOString().slice(0, -1) +
    (offset < 0 ? "-" : "+") +
    pad2(Math.abs(offset) / 60) +
    ":" +
    pad2(Math.abs(offset) % 60)
  );
}

function resolveLocale<TCtx, TWire, TOut>(
  io: SignatureIO,
  signature: LoomSignature<TCtx, TWire, TOut>,
  opts: CompileSignatureOptions
): LocaleCode {
  return opts.locale ?? io.locale ?? signature.defaultLocale ?? DEFAULT_LOCALE;
}

function resolveDomainPreset<TCtx, TWire, TOut>(
  io: SignatureIO,
  signature: LoomSignature<TCtx, TWire, TOut>,
  opts: CompileSignatureOptions
): DomainPresetId {
  return opts.domainPreset ?? io.domainPreset ?? signature.defaultDomainPreset ?? DEFAULT_DOMAIN_PRESET;
}

/**
 * Compile a declarative `LoomSignature` + context + input payload into a pure
 * `Request` with `outputContract`, conditional policy pruning, bilingual locale
 * & domain preset kernel framing, and `[Sig:<id>#<digest8>]` prefix preserving
 * `request.hash === hash(stage, system, input)`.
 */
export function compileSignatureRequest<TCtx, TWire, TOut>(
  io: SignatureIO,
  signature: LoomSignature<TCtx, TWire, TOut>,
  ctx: TCtx,
  inputBody: unknown,
  opts: CompileSignatureOptions = {}
): CompiledSignatureRequest<TWire> {
  const locale = resolveLocale(io, signature, opts);
  const domainPreset = resolveDomainPreset(io, signature, opts);

  const resolvedSchema =
    typeof signature.wireSchema === "function" ? signature.wireSchema(ctx) : signature.wireSchema;
  const outputContract = getCachedOutputContract(
    signature.id,
    resolvedSchema,
    signature.complexReasoning,
    signature.discriminantKeys
  );

  const activePolicyIds: string[] = [];
  const activeRules: string[] = [];
  for (const clause of signature.policies ?? []) {
    if (!clause.when(ctx)) continue;
    const rawRule = typeof clause.rule === "function" ? clause.rule(ctx, locale) : clause.rule;
    const trimmed = rawRule.trim();
    if (!trimmed) continue;
    activePolicyIds.push(clause.id);
    activeRules.push(trimmed);
  }

  const digest8 = outputContract.schemaDigest.slice(0, 8);
  const header = `[Sig:${signature.id}#${digest8}]`;
  const kernelText =
    opts.kernelOverride ?? resolveSignatureKernel(signature.kernel, { locale, domainPreset });
  const systemParts = [header, kernelText, ...activeRules];
  if (opts.extraInstruction?.trim()) {
    systemParts.push(opts.extraInstruction.trim());
  }
  const system = systemParts.join("\n");

  const omitPrincipal =
    opts.omitPrincipalContext ?? opts.omitOwnerContext ?? signature.kernel === "public_extractor";
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let inputEnvelope: Record<string, unknown>;
  if (omitPrincipal) {
    inputEnvelope = {
      now: formatLocalStamp(io.now),
      timeZone,
      context: inputBody,
    };
  } else if (io.owner !== undefined) {
    inputEnvelope = {
      owner: io.owner,
      role: io.role ?? "",
      rules: io.rules,
      ...(io.principal !== undefined ? { principal: io.principal } : {}),
      ...(io.namespace !== undefined ? { namespace: io.namespace } : {}),
      now: formatLocalStamp(io.now),
      timeZone,
      context: inputBody,
    };
  } else {
    inputEnvelope = {
      ...(io.principal !== undefined ? { principal: io.principal } : {}),
      ...(io.namespace !== undefined ? { namespace: io.namespace } : {}),
      ...(io.role !== undefined ? { role: io.role } : {}),
      ...(io.rules !== undefined ? { rules: io.rules } : {}),
      now: formatLocalStamp(io.now),
      timeZone,
      context: inputBody,
    };
  }
  const input = JSON.stringify(inputEnvelope);

  const stage =
    opts.stageOverride ?? (typeof signature.stage === "function" ? signature.stage(ctx) : signature.stage);

  const request: Request = {
    stage,
    system,
    input,
    ...(opts.source !== undefined ? { source: opts.source } : {}),
    hash: hash(stage, system, input),
    outputContract,
  };

  return {
    request,
    wireSchema: resolvedSchema,
    outputContract,
    activePolicyIds,
    locale,
    domainPreset,
  };
}

function diagnosticsFromZodError(err: z.ZodError | undefined, fallbackMsg: string): SignatureDiagnostic[] {
  if (!err || err.issues.length === 0) {
    return [{ code: "schema_parse", message: fallbackMsg }];
  }
  return err.issues.slice(0, 8).map((issue) => ({
    code: String(issue.code),
    path: issue.path.length > 0 ? issue.path.join(".") : undefined,
    message: issue.message,
  }));
}

function formatRepairDirective(diagnostics: readonly SignatureDiagnostic[], locale: LocaleCode): string {
  const pack = getLocalePolicyPack(locale);
  const lines = diagnostics
    .slice(0, 8)
    .map((d) => `- [${d.code}]${d.path ? ` (${d.path})` : ""}: ${d.message}`);
  return [pack.repairDirectiveHeader, ...lines].join("\n");
}

function unwrapInferenceOutput(
  signatureId: string,
  raw: string | ModelResponse,
  policy?: ModelPolicyHook
): string {
  if (typeof raw === "string") return raw;
  if (policy && raw.reported.trim()) {
    assertModelAllowed(raw.reported, policy);
  }
  if (raw.rejected) {
    throw new SignatureExecutionError(signatureId, raw.rejected, [
      { code: "model_rejected", message: raw.rejected },
    ]);
  }
  return raw.text;
}

async function evaluateAttempt<TCtx, TWire, TOut>(
  signature: LoomSignature<TCtx, TWire, TOut>,
  wireSchema: z.ZodType<TWire>,
  ctx: TCtx,
  rawText: string,
  locale: LocaleCode
): Promise<
  | { ok: true; value: TOut; rationale?: string }
  | {
      ok: false;
      diagnostics: SignatureDiagnostic[];
      fatal: boolean;
      error: string;
      wire?: TWire;
    }
> {
  const pack = getLocalePolicyPack(locale);
  const parsed = parseWithCompiledSchema(wireSchema, rawText, {
    locale,
    normalizeInbound: signature.normalizeInbound ? (raw) => signature.normalizeInbound!(raw, ctx) : undefined,
  });

  if (!parsed.success) {
    return {
      ok: false,
      diagnostics: diagnosticsFromZodError(parsed.zodError, parsed.error),
      fatal: false,
      error: parsed.error,
    };
  }

  if (!signature.parseAndVerify) {
    return {
      ok: true,
      value: parsed.data as unknown as TOut,
      rationale: parsed.rationale,
    };
  }

  const verified = await signature.parseAndVerify(parsed.data, ctx);
  if (verified.ok) {
    return {
      ok: true,
      value: verified.value,
      rationale: parsed.rationale,
    };
  }

  return {
    ok: false,
    diagnostics: verified.diagnostics,
    fatal: verified.fatal === true,
    error: verified.error ?? verified.diagnostics[0]?.message ?? pack.messages.verificationFailed,
    wire: parsed.data,
  };
}

/**
 * Execute a declarative `LoomSignature`, enforcing any configured `modelPolicyHook`
 * and applying optional budget-guarded 1-shot diagnostic self-healing ONLY when
 * `signature.retryable === true`, the failure is non-fatal, and
 * `(io.remainingCalls?.() ?? Infinity) > reserve`.
 */
export async function runSignature<TCtx, TWire, TOut>(
  io: SignatureIO,
  signature: LoomSignature<TCtx, TWire, TOut>,
  ctx: TCtx,
  inputBody: unknown,
  opts: RunSignatureOptions = {}
): Promise<RunSignatureResult<TOut>> {
  io.signal?.throwIfAborted();
  const effectivePolicy = opts.modelPolicyHook ?? io.modelPolicyHook;
  const effectiveModelId = opts.modelId ?? io.modelId;
  if (effectivePolicy && effectiveModelId !== undefined) {
    assertModelAllowed(effectiveModelId, effectivePolicy);
  }

  const compiled = compileSignatureRequest(io, signature, ctx, inputBody, opts);
  const firstRaw = await io.infer(compiled.request);
  io.signal?.throwIfAborted();
  const firstText = unwrapInferenceOutput(signature.id, firstRaw, effectivePolicy);

  const firstEval = await evaluateAttempt(signature, compiled.wireSchema, ctx, firstText, compiled.locale);
  if (firstEval.ok) {
    return {
      value: firstEval.value,
      ...(firstEval.rationale !== undefined ? { rationale: firstEval.rationale } : {}),
      repaired: false,
      attempts: 1,
      diagnostics: [],
      requestHash: compiled.request.hash,
      schemaDigest: compiled.outputContract.schemaDigest,
      activePolicyIds: compiled.activePolicyIds,
      locale: compiled.locale,
      domainPreset: compiled.domainPreset,
    };
  }

  const reserve = opts.reserve ?? 0;
  const remaining = io.remainingCalls?.() ?? Infinity;
  const canRetry =
    signature.retryable === true &&
    !firstEval.fatal &&
    firstEval.diagnostics.length > 0 &&
    remaining > reserve;

  if (!canRetry) {
    const fallback = signature.onRepairExhausted?.(firstEval.diagnostics, firstEval.wire, ctx);
    if (fallback !== undefined) {
      return {
        value: fallback,
        repaired: false,
        attempts: 1,
        diagnostics: firstEval.diagnostics,
        requestHash: compiled.request.hash,
        schemaDigest: compiled.outputContract.schemaDigest,
        activePolicyIds: compiled.activePolicyIds,
        locale: compiled.locale,
        domainPreset: compiled.domainPreset,
      };
    }
    throw new SignatureExecutionError(signature.id, firstEval.error, firstEval.diagnostics);
  }

  io.signal?.throwIfAborted();
  const repairBody = signature.buildRepairInput
    ? signature.buildRepairInput(inputBody, firstEval.diagnostics, firstEval.wire ?? firstText, ctx)
    : {
        originalContext: inputBody,
        repairRequired: {
          diagnostics: firstEval.diagnostics,
          previousOutputExcerpt: firstText.slice(0, 1200),
        },
      };

  const repairDirective = formatRepairDirective(firstEval.diagnostics, compiled.locale);
  const combinedExtra = opts.extraInstruction?.trim()
    ? `${opts.extraInstruction.trim()}\n${repairDirective}`
    : repairDirective;
  const repairCompiled = compileSignatureRequest(io, signature, ctx, repairBody, {
    ...opts,
    extraInstruction: combinedExtra,
  });

  const secondRaw = await io.infer(repairCompiled.request);
  io.signal?.throwIfAborted();
  const secondText = unwrapInferenceOutput(signature.id, secondRaw, effectivePolicy);

  const secondEval = await evaluateAttempt(
    signature,
    repairCompiled.wireSchema,
    ctx,
    secondText,
    repairCompiled.locale
  );
  if (secondEval.ok) {
    return {
      value: secondEval.value,
      ...(secondEval.rationale !== undefined ? { rationale: secondEval.rationale } : {}),
      repaired: true,
      attempts: 2,
      diagnostics: firstEval.diagnostics,
      requestHash: repairCompiled.request.hash,
      schemaDigest: repairCompiled.outputContract.schemaDigest,
      activePolicyIds: repairCompiled.activePolicyIds,
      locale: repairCompiled.locale,
      domainPreset: repairCompiled.domainPreset,
    };
  }

  const fallback = signature.onRepairExhausted?.(secondEval.diagnostics, secondEval.wire, ctx);
  if (fallback !== undefined) {
    return {
      value: fallback,
      repaired: true,
      attempts: 2,
      diagnostics: secondEval.diagnostics,
      requestHash: repairCompiled.request.hash,
      schemaDigest: repairCompiled.outputContract.schemaDigest,
      activePolicyIds: repairCompiled.activePolicyIds,
      locale: repairCompiled.locale,
      domainPreset: repairCompiled.domainPreset,
    };
  }

  throw new SignatureExecutionError(signature.id, secondEval.error, secondEval.diagnostics);
}
