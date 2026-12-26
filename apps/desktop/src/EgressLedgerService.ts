import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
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
}): {
  maskedText: string;
  shield: ReversiblePiiShield | null;
  streamUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null;
} {
  const isLocal = isLocalEndpointOrigin(params.baseUrl);
  let shield: ReversiblePiiShield | null = null;
  let streamUnmasker: ReturnType<ReversiblePiiShield["createStreamUnmasker"]> | null = null;
  let maskedText = params.outboundText;
  let replacedCount = 0;

  if (params.enabledPiiShield && !isLocal) {
    shield = createReversiblePiiShield();
    const res = shield.mask(params.outboundText);
    maskedText = res.text;
    replacedCount = res.replacedCount;
    streamUnmasker = shield.createStreamUnmasker();
  }

  if (params.db && !isLocal && (params.attachedPaths.length > 0 || replacedCount > 0)) {
    let origin: string | null = null;
    if (params.baseUrl) {
      try {
        origin = new URL(params.baseUrl).origin;
      } catch {
        origin = params.baseUrl.slice(0, 128);
      }
    }
    const items =
      params.attachedPaths.length > 0
        ? params.attachedPaths.slice(0, 50).map((localPath) => ({
            sessionId: params.sessionId,
            turnId: params.turnId,
            providerId: params.providerId,
            modelId: params.modelId,
            endpointOrigin: origin,
            localPath,
            scopeSummary: "attachment_or_document",
            piiShieldCount: replacedCount,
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
  return { maskedText, shield, streamUnmasker };
}
