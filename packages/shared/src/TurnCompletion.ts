import { t } from "./I18nRuntime.js";

export function incompleteTurnReason(stopReason: string) {
  switch (stopReason?.toLowerCase()) {
    case "max_tokens":
    case "max_output_tokens":
    case "length":
      return t("rt.turn.truncated");
    case "content_filter":
    case "refusal":
    case "safety":
      return t("rt.turn.filtered");
    case "max_turn_requests":
    case "repeat_tool_guard":
    case "incomplete":
    case "error":
    case "failed":
      return t("rt.turn.incomplete");
    default:
      return undefined;
  }
}

export class IncompleteTurnError extends Error {}

export function checkTurnCompletion(stopReason: string) {
  const reason = incompleteTurnReason(stopReason);
  if (reason) throw new IncompleteTurnError(reason);
}
