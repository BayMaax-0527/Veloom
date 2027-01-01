import { BoundedLruMap } from "@veloom/shared/LlmResilience.js";

export interface ApprovalSuggestionInput {
  kind: string;
  permKey: string;
  title: string;
  isReadOnly?: boolean;
}

export interface ApprovalRuleSuggestion {
  suggestRemember: boolean;
  patternKey: string;
  count: number;
  title: string;
}

const DEFAULT_APPROVAL_SUGGEST_THRESHOLD = 3;
const MAX_APPROVAL_SUGGEST_SESSIONS = 200;

export class ApprovalSuggestionTracker {
  private readonly counts = new BoundedLruMap<string, Map<string, number>>(MAX_APPROVAL_SUGGEST_SESSIONS);
  private readonly threshold: number;

  constructor(threshold = DEFAULT_APPROVAL_SUGGEST_THRESHOLD) {
    this.threshold = Math.max(2, Math.floor(threshold));
  }

  recordManualApproval(sessionId: string, input: ApprovalSuggestionInput): ApprovalRuleSuggestion | null {
    // Strictly only suggest remembering repeatable read-only approvals; never escalate writes/exec/network.
    if (input.isReadOnly !== true) return null;
    if (!sessionId || !input.permKey) return null;
    const patternKey = `${input.kind}:${input.permKey}`;
    let sessionMap = this.counts.get(sessionId);
    if (!sessionMap) {
      sessionMap = new Map<string, number>();
      this.counts.set(sessionId, sessionMap);
    }
    const next = (sessionMap.get(patternKey) ?? 0) + 1;
    sessionMap.set(patternKey, next);
    if (next < this.threshold) return null;
    return {
      suggestRemember: true,
      patternKey,
      count: next,
      title: input.title,
    };
  }

  clearSession(sessionId: string): void {
    this.counts.delete(sessionId);
  }
}
