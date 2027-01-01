import { recordEgressEntries } from "./EgressLedgerService.js";
import type { MainRuntime } from "./MainRuntime.js";

export function stripCloudMessageImages<T extends { content: string; images?: unknown[] }>(
  messages: T[],
  enabled: boolean
): number {
  if (!enabled) return 0;
  let strippedImages = 0;
  for (const msg of messages) {
    if (msg.images?.length) {
      strippedImages += msg.images.length;
      msg.images = undefined;
    }
  }
  if (strippedImages > 0 && messages.length > 0) {
    const lastMsg = messages.at(-1)!;
    lastMsg.content = [
      lastMsg.content,
      `[隐私保护：已拦截 ${strippedImages} 张未脱敏原图发往云端模型，请使用本机隐私模型或先手动打码]`,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  return strippedImages;
}

export function stripCloudToolResultImages<T extends { outputText: string; images?: unknown[] }>(
  output: T,
  enabled: boolean
): T {
  if (!enabled || !output.images?.length) return output;
  const note = `[隐私保护：已拦截 ${output.images.length} 张动态读取的未脱敏原图发往云端模型，请使用本机隐私模型或先手动打码]`;
  return {
    ...output,
    images: undefined,
    outputText: [output.outputText, note].filter(Boolean).join("\n\n"),
  };
}

export function recordLoomiDirectEgress(
  rt: MainRuntime,
  params: {
    sessionId: string;
    turnId: string;
    providerId: string;
    modelId: string | null;
    baseUrl?: string | null;
    attachedPaths: ReadonlySet<string>;
    maskedCount: number;
    shieldEnabled: boolean;
  }
): void {
  if (typeof rt.db?.getRawDatabase !== "function") return;
  if (params.attachedPaths.size === 0 && params.maskedCount === 0 && !params.shieldEnabled) return;
  let endpointOrigin: string | null = null;
  try {
    endpointOrigin = params.baseUrl ? new URL(params.baseUrl).origin : null;
  } catch {
    endpointOrigin = params.baseUrl ? params.baseUrl.slice(0, 128) : null;
  }
  const paths = [...params.attachedPaths];
  try {
    recordEgressEntries(
      rt.db.getRawDatabase(),
      paths.length > 0
        ? paths.slice(0, 50).map((localPath, idx) => ({
            sessionId: params.sessionId,
            turnId: params.turnId,
            providerId: params.providerId,
            modelId: params.modelId,
            endpointOrigin,
            localPath,
            scopeSummary: "loomi_turn_attachment",
            piiShieldCount: idx === 0 ? params.maskedCount : 0,
          }))
        : [
            {
              sessionId: params.sessionId,
              turnId: params.turnId,
              providerId: params.providerId,
              modelId: params.modelId,
              endpointOrigin,
              localPath: null,
              scopeSummary: "loomi_prompt_text",
              piiShieldCount: params.maskedCount,
            },
          ]
    );
  } catch {
    // non-fatal ledger write
  }
}
