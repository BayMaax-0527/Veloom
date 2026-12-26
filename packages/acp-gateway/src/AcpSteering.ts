import type * as acp from "@agentclientprotocol/sdk";
import type { ProviderId, TurnSteerMode } from "@veloom/shared/Types.js";

export type AcpSteerStrategy = "extension" | "concurrent_prompt" | "interrupt_restart";

export type AcpExtensionSteerOutcome = "injected" | "promptRequired" | "failed" | "unsupported";

export const ACP_STEERING_EXTENSION_METHOD = "_session/steering" as const;

export function supportsAcpSteeringExtension(initResult?: acp.InitializeResponse | null): boolean {
  if (!initResult || typeof initResult !== "object") return false;
  const meta = (initResult as Record<string, unknown>)._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const steering = (meta as Record<string, unknown>).steering;
  if (steering === true) return true;
  if (steering && typeof steering === "object" && !Array.isArray(steering)) {
    const rec = steering as Record<string, unknown>;
    return rec.supported === true || rec.enabled === true;
  }
  return false;
}

export function detectAcpSteerStrategy(
  providerId: ProviderId,
  initResult?: acp.InitializeResponse | null
): AcpSteerStrategy {
  if (supportsAcpSteeringExtension(initResult)) return "extension";
  if (providerId === "antigravity") return "concurrent_prompt";
  return "interrupt_restart";
}

export function acpSteerStrategyToUiMode(strategy: AcpSteerStrategy): TurnSteerMode {
  return strategy === "interrupt_restart" ? "interrupt_restart" : "inject";
}

export function parseAcpExtensionSteerOutcome(raw: unknown): AcpExtensionSteerOutcome {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "injected";
  const rec = raw as Record<string, unknown>;
  const rawOutcome =
    typeof rec.outcome === "string"
      ? rec.outcome
      : typeof rec.status === "string"
        ? rec.status
        : typeof rec.result === "string"
          ? rec.result
          : "";
  const normalized = rawOutcome.trim().toLowerCase();
  if (!normalized || normalized === "injected" || normalized === "accepted" || normalized === "ok") {
    return "injected";
  }
  if (
    normalized === "promptrequired" ||
    normalized === "prompt_required" ||
    normalized === "idle" ||
    normalized === "not_running"
  ) {
    return "promptRequired";
  }
  if (normalized === "unsupported" || normalized === "not_supported") {
    return "unsupported";
  }
  return "failed";
}

export function isAcpMethodNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as Record<string, unknown>;
  if (rec.code === -32601) return true;
  const msg = error instanceof Error ? error.message : String(rec.message ?? "");
  return /method not found|unknown (?:acp )?(?:request )?method|unsupported method|-32601/i.test(msg);
}
