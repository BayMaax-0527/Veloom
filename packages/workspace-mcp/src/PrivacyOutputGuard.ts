import { request } from "node:http";
import { createReversiblePiiShield, type ReversiblePiiShield } from "@veloom/shared/ReversiblePiiShield.js";
import {
  type PrivacyShieldBridgeRequest,
  type PrivacyShieldBridgeResponse,
  parseAuthenticatedOfficeEndpoint,
} from "./OfficeWriteApproval.js";

export interface WorkspacePrivacyFlags {
  turnId?: string;
  privacyShield?: boolean;
  blockRawCloudImages?: boolean;
}

const MAX_PRIVACY_SHIELD_BRIDGE_BYTES = 4 * 1024 * 1024;
let cachedTurnId: string | undefined;
let turnShield: ReversiblePiiShield | null = null;

function getTurnShield(turnId: string | undefined): ReversiblePiiShield {
  if (!turnShield || cachedTurnId !== turnId) {
    cachedTurnId = turnId;
    turnShield = createReversiblePiiShield();
  }
  return turnShield;
}

function unmaskValueLocal(shield: ReversiblePiiShield, value: unknown, depth = 0): unknown {
  if (depth > 16 || value == null) return value;
  if (typeof value === "string") return value ? shield.unmask(value) : value;
  if (Array.isArray(value)) return value.map((item) => unmaskValueLocal(shield, item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = unmaskValueLocal(shield, v, depth + 1);
    }
    return out;
  }
  return value;
}

function invokeHostPrivacyShield(
  endpoint: string | undefined,
  payload: PrivacyShieldBridgeRequest,
  signal?: AbortSignal
): Promise<{ supported: false } | ({ supported: true } & PrivacyShieldBridgeResponse)> {
  if (!endpoint) return Promise.resolve({ supported: false });
  const { socketPath, token } = parseAuthenticatedOfficeEndpoint(endpoint);
  if (!socketPath || !token) return Promise.resolve({ supported: false });
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  if (body.byteLength > MAX_PRIVACY_SHIELD_BRIDGE_BYTES) {
    return Promise.resolve({ supported: false });
  }
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ supported: false });
      return;
    }
    let settled = false;
    const finish = (res: { supported: false } | ({ supported: true } & PrivacyShieldBridgeResponse)) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve(res);
    };
    const req = request(
      {
        socketPath,
        path: "/privacy-shield",
        method: "POST",
        agent: false,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json;charset=utf-8",
          "content-length": String(body.byteLength),
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          finish({ supported: false });
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (part) => {
          const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
          total += buf.byteLength;
          if (total > MAX_PRIVACY_SHIELD_BRIDGE_BYTES) {
            res.destroy();
            finish({ supported: false });
            return;
          }
          chunks.push(buf);
        });
        res.once("error", () => finish({ supported: false }));
        res.once("aborted", () => finish({ supported: false }));
        res.once("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as PrivacyShieldBridgeResponse;
            finish({ supported: true, ...parsed });
          } catch {
            finish({ supported: false });
          }
        });
      }
    );
    const onAbort = () => {
      req.destroy();
      finish({ supported: false });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.once("error", () => finish({ supported: false }));
    req.end(body);
  });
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

export async function guardWorkspaceTextOutputAsync(
  text: string,
  flags?: WorkspacePrivacyFlags,
  approvalEndpoint?: string,
  signal?: AbortSignal
): Promise<string> {
  if (!text) return text;
  const hostRes = await invokeHostPrivacyShield(approvalEndpoint, { op: "mask_output", text }, signal);
  if (hostRes.supported && typeof hostRes.text === "string") {
    return hostRes.text;
  }
  return guardWorkspaceTextOutput(text, flags);
}

export async function unmaskWorkspaceInputAsync<T>(
  tool: string,
  args: T,
  approvalEndpoint?: string,
  flags?: WorkspacePrivacyFlags,
  signal?: AbortSignal
): Promise<T> {
  if (args == null) return args;
  const hostRes = await invokeHostPrivacyShield(approvalEndpoint, { op: "unmask_args", tool, args }, signal);
  if (hostRes.supported && "args" in hostRes) {
    return hostRes.args as T;
  }
  if (turnShield && (!flags?.turnId || cachedTurnId === flags.turnId)) {
    return unmaskValueLocal(turnShield, args) as T;
  }
  return args;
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

export async function guardWorkspaceDocumentResultAsync(
  res: { outputText: string; images: Array<{ mimeType: string; dataBase64: string }> },
  flags?: WorkspacePrivacyFlags,
  approvalEndpoint?: string,
  signal?: AbortSignal
): Promise<{
  content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>;
}> {
  const hostRes = await invokeHostPrivacyShield(
    approvalEndpoint,
    { op: "mask_output", text: res.outputText ?? "" },
    signal
  );
  if (!hostRes.supported) {
    return guardWorkspaceDocumentResult(res, flags);
  }
  const maskedText = typeof hostRes.text === "string" ? hostRes.text : res.outputText;
  const blockImages = Boolean(
    hostRes.blockRawCloudImages || hostRes.shieldActive || isWorkspaceRawImageBlocked(flags)
  );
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
