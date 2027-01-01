import { createReversiblePiiShield, type ReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";

export interface WorkspacePrivacyFlags {
  turnId?: string;
  privacyShield?: boolean;
  blockRawCloudImages?: boolean;
}

let cachedTurnId: string | undefined;
let turnShield: ReversiblePiiShield | null = null;

function getTurnShield(turnId: string | undefined): ReversiblePiiShield {
  if (!turnShield || cachedTurnId !== turnId) {
    cachedTurnId = turnId;
    turnShield = createReversiblePiiShield();
  }
  return turnShield;
}

export function isWorkspacePrivacyShieldActive(flags?: WorkspacePrivacyFlags): boolean {
  return Boolean(flags?.privacyShield || process.env.VELOOM_PRIVACY_SHIELD === "1");
}

export function isWorkspaceRawImageBlocked(flags?: WorkspacePrivacyFlags): boolean {
  return Boolean(
    flags?.blockRawCloudImages ||
      process.env.VELOOM_BLOCK_RAW_CLOUD_IMAGES === "1" ||
      isWorkspacePrivacyShieldActive(flags)
  );
}

export function guardWorkspaceTextOutput(text: string, flags?: WorkspacePrivacyFlags): string {
  if (!text || !isWorkspacePrivacyShieldActive(flags)) return text;
  return getTurnShield(flags?.turnId).mask(text).text;
}

export function guardWorkspaceDocumentResult(
  res: { outputText: string; images: Array<{ mimeType: string; dataBase64: string }> },
  flags?: WorkspacePrivacyFlags
): {
  content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>;
} {
  const blockImages = isWorkspaceRawImageBlocked(flags);
  const maskedText = guardWorkspaceTextOutput(res.outputText, flags);
  if (blockImages && res.images.length > 0) {
    const notice = `[隐私保护：已拦截 ${res.images.length} 张未脱敏原图发往外部 ACP 模型，请使用本机隐私模型或先手动打码]`;
    return {
      content: [{ type: "text" as const, text: [maskedText, notice].filter(Boolean).join("\n\n") }],
    };
  }
  return {
    content: [
      { type: "text" as const, text: maskedText },
      ...res.images.map((img) => ({
        type: "image" as const,
        mimeType: img.mimeType,
        data: img.dataBase64,
      })),
    ],
  };
}
