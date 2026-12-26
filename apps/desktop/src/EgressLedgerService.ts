import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { DocumentScope } from "@veloom/shared/DocumentReader.js";
import { createReversiblePiiShield, type ReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";

export interface EgressLedgerEntry {
  id: string;
  sessionId: string | null;
  turnId: string | null;
  providerId: string | null;
  modelId: string | null;
  endpointOrigin: string | null;
  localPath: string | null;
  scopeSummary: string | null;
  piiShieldCount: number;
  createdAt: string;
}

export interface RecordEgressInput {
  sessionId?: string | null;
  turnId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  endpointOrigin?: string | null;
  localPath?: string | null;
  scopeSummary?: string | null;
  piiShieldCount?: number;
}

export function isLocalEndpointOrigin(baseUrl?: string | null): boolean {
  const raw = baseUrl?.trim();
  if (!raw) return false;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".local")) {
      return true;
    }
    if (/^10\.\d+\.\d+\.\d+$/.test(host) || /^192\.168\.\d+\.\d+$/.test(host)) return true;
    const m172 = /^172\.(\d+)\.\d+\.\d+$/.exec(host);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
    return false;
  } catch {
    return false;
  }
}

export function recordEgressEntries(db: DatabaseSync, entries: readonly RecordEgressInput[]): number {
  if (entries.length === 0) return 0;
  const stmt = db.prepare(
    `INSERT INTO egress_ledger (
       id, session_id, turn_id, provider_id, model_id, endpoint_origin,
       local_path, scope_summary, pii_shield_count, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const now = new Date().toISOString();
  let count = 0;
  for (const e of entries) {
    stmt.run(
      randomUUID(),
      e.sessionId ?? null,
      e.turnId ?? null,
      e.providerId ?? null,
      e.modelId ?? null,
      e.endpointOrigin ?? null,
      e.localPath ? e.localPath.slice(0, 1024) : null,
      e.scopeSummary ? e.scopeSummary.slice(0, 500) : null,
      Math.max(0, Math.floor(e.piiShieldCount ?? 0)),
      now
    );
    count += 1;
  }
  return count;
}

export function listEgressLedger(
  db: DatabaseSync,
  options?: { sessionId?: string | null; limit?: number }
): EgressLedgerEntry[] {
  const limit = Math.max(1, Math.min(500, Math.floor(options?.limit ?? 100)));
  const rows = options?.sessionId
    ? (db
        .prepare(
          `SELECT id, session_id, turn_id, provider_id, model_id, endpoint_origin,
                  local_path, scope_summary, pii_shield_count, created_at
           FROM egress_ledger
           WHERE session_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(options.sessionId, limit) as Array<Record<string, unknown>>)
    : (db
        .prepare(
          `SELECT id, session_id, turn_id, provider_id, model_id, endpoint_origin,
                  local_path, scope_summary, pii_shield_count, created_at
           FROM egress_ledger
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`
        )
        .all(limit) as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: String(r.id),
    sessionId: r.session_id ? String(r.session_id) : null,
    turnId: r.turn_id ? String(r.turn_id) : null,
    providerId: r.provider_id ? String(r.provider_id) : null,
    modelId: r.model_id ? String(r.model_id) : null,
    endpointOrigin: r.endpoint_origin ? String(r.endpoint_origin) : null,
    localPath: r.local_path ? String(r.local_path) : null,
    scopeSummary: r.scope_summary ? String(r.scope_summary) : null,
    piiShieldCount: Number(r.pii_shield_count ?? 0),
    createdAt: String(r.created_at),
  }));
}

function summarizeDocumentScope(scope: DocumentScope | undefined): string {
  if (!scope) return "attachment_or_document";
  const parts: string[] = [];
  if (scope.revision) parts.push(`rev:${scope.revision.slice(0, 12)}`);
  if (scope.allowedNodeIds?.length) parts.push(`nodes:${scope.allowedNodeIds.length}`);
  const imgCount = scope.imageRevisions ? Object.keys(scope.imageRevisions).length : 0;
  if (imgCount > 0) parts.push(`images:${imgCount}`);
  return parts.length > 0 ? parts.join(";") : "attachment_or_document";
}

function resolveOrigin(baseUrl?: string | null): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return baseUrl.slice(0, 128);
  }
}

export function unmaskToolArgsDeep(shield: ReversiblePiiShield, value: unknown, depth = 0): unknown {
  if (depth > 8 || value == null) return value;
  if (typeof value === "string") return shield.unmask(value);
  if (Array.isArray(value)) return value.map((item) => unmaskToolArgsDeep(shield, item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = unmaskToolArgsDeep(shield, v, depth + 1);
    }
    return out;
  }
  return value;
}

export function recordDynamicEgressRead(
  db: DatabaseSync | null | undefined,
  meta: {
    sessionId: string;
    turnId: string;
    providerId: string;
    modelId: string | null;
    baseUrl?: string | null;
  },
  localPath: string,
  scopeSummary = "tool_read"
): void {
  if (!db || !localPath.trim() || isLocalEndpointOrigin(meta.baseUrl)) return;
  try {
    recordEgressEntries(db, [
      {
        sessionId: meta.sessionId,
        turnId: meta.turnId,
        providerId: meta.providerId,
        modelId: meta.modelId,
        endpointOrigin: resolveOrigin(meta.baseUrl),
        localPath: localPath.trim(),
        scopeSummary,
        piiShieldCount: 0,
      },
    ]);
  } catch {
    // non-fatal ledger write
  }
}

export function prepareTurnEgressContext(params: {
  db?: DatabaseSync | null;
  enabledPiiShield: boolean;
  sessionId: string;
  turnId: string;
  providerId: string;
  modelId: string | null;
  baseUrl?: string | null;
  attachedPaths: readonly string[];
  outboundText: string;
  messages?: Array<{ content: string; materials?: Array<{ text: string }> }>;
  documentScopes?: ReadonlyMap<string, DocumentScope>;
}): {
  maskedText: string;
  shield: ReversiblePiiShield | null;
  streamUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null;
  thoughtUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null;
  unmaskArgs: (args: Record<string, unknown>) => Record<string, unknown>;
  flushAll: (onText?: (chunk: string) => void, onThought?: (chunk: string) => void) => void;
  recordDynamicRead: (localPath: string, scopeSummary?: string) => void;
} {
  const isLocal = isLocalEndpointOrigin(params.baseUrl);
  let shield: ReversiblePiiShield | null = null;
  let streamUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null = null;
  let thoughtUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null = null;
  let maskedText = params.outboundText;
  let replacedCount = 0;

  if (params.enabledPiiShield && !isLocal) {
    shield = createReversiblePiiShield();
    if (params.messages && params.messages.length > 0) {
      for (const msg of params.messages) {
        if (typeof msg.content === "string" && msg.content.length > 0) {
          const res = shield.mask(msg.content);
          msg.content = res.text;
          replacedCount += res.replacedCount;
        }
        if (Array.isArray(msg.materials)) {
          for (const mat of msg.materials) {
            if (typeof mat.text === "string" && mat.text.length > 0) {
              const res = shield.mask(mat.text);
              mat.text = res.text;
              replacedCount += res.replacedCount;
            }
          }
        }
      }
      maskedText = params.messages.at(-1)?.content ?? params.outboundText;
    } else {
      const res = shield.mask(params.outboundText);
      maskedText = res.text;
      replacedCount = res.replacedCount;
    }
    streamUnmasker = shield.createStreamUnmasker();
    thoughtUnmasker = shield.createStreamUnmasker();
  }

  if (params.db && !isLocal && (params.attachedPaths.length > 0 || replacedCount > 0)) {
    const origin = resolveOrigin(params.baseUrl);
    const items =
      params.attachedPaths.length > 0
        ? params.attachedPaths.slice(0, 50).map((localPath, idx) => ({
            sessionId: params.sessionId,
            turnId: params.turnId,
            providerId: params.providerId,
            modelId: params.modelId,
            endpointOrigin: origin,
            localPath,
            scopeSummary: summarizeDocumentScope(params.documentScopes?.get(localPath)),
            piiShieldCount: idx === 0 ? replacedCount : 0,
          }))
        : [
            {
              sessionId: params.sessionId,
              turnId: params.turnId,
              providerId: params.providerId,
              modelId: params.modelId,
              endpointOrigin: origin,
              localPath: null,
              scopeSummary: "prompt_text",
              piiShieldCount: replacedCount,
            },
          ];
    try {
      recordEgressEntries(params.db, items);
    } catch {
      // non-fatal ledger write
    }
  }

  const seenDynamicReads = new Set<string>(params.attachedPaths);
  return {
    maskedText,
    shield,
    streamUnmasker,
    thoughtUnmasker,
    unmaskArgs: (args) => (shield ? (unmaskToolArgsDeep(shield, args) as Record<string, unknown>) : args),
    flushAll: (onText, onThought) => {
      const textTail = streamUnmasker?.flush();
      if (textTail) onText?.(textTail);
      const thoughtTail = thoughtUnmasker?.flush();
      if (thoughtTail) onThought?.(thoughtTail);
    },
    recordDynamicRead: (localPath, scopeSummary = "tool_read") => {
      const clean = localPath.trim();
      if (!clean || seenDynamicReads.has(clean) || seenDynamicReads.size > 200) return;
      seenDynamicReads.add(clean);
      recordDynamicEgressRead(params.db, params, clean, scopeSummary);
    },
  };
}
