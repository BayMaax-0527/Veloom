import type * as acp from "@agentclientprotocol/sdk";
import type {
  ToolCallDiffPreview,
  ToolCallImagePreview,
  ToolCallLocationItem,
} from "../../shared/src/Types.js";

export const MAX_INPUT_PREVIEW_CHARS = 700;
export const MAX_OUTPUT_PREVIEW_CHARS = 2600;
export const MAX_DIFF_TEXT_CHARS = 4000;
export const MAX_TOOL_OUTPUT_IMAGES = 3;
export const MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS = 2_000_000;

const SAFE_IMAGE_MIME_RE = /^image\/(?:png|jpeg|jpg|webp|gif)$/i;
const SAFE_DATA_IMAGE_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;
const SAFE_BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export function truncatePreviewText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n…（已截断，共 ${text.length} 字符）`;
}

export function extractContentBlockText(block?: acp.ContentBlock | null): string {
  if (!block || typeof block !== "object") return "";
  if (block.type === "text") return block.text ?? "";
  if (block.type === "resource_link") {
    return `[资源：${block.name || block.uri}]`;
  }
  if (block.type === "resource") {
    const res = block.resource as { text?: string; uri?: string } | undefined;
    if (typeof res?.text === "string" && res.text.trim()) return res.text;
    return `[嵌入资源：${res?.uri ?? "resource"}]`;
  }
  if (block.type === "image") return "[图片]";
  if (block.type === "audio") return "[音频]";
  return "";
}

export function extractLocations(
  locations?: acp.ToolCallLocation[] | null
): ToolCallLocationItem[] | undefined {
  if (!Array.isArray(locations) || locations.length === 0) return undefined;
  const result: ToolCallLocationItem[] = [];
  for (const loc of locations) {
    if (loc && typeof loc.path === "string" && loc.path.trim()) {
      result.push({ path: loc.path, line: loc.line ?? null });
    }
  }
  return result.length > 0 ? result : undefined;
}

export function formatCompactUnknown(value: unknown, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? truncatePreviewText(trimmed, maxChars) : undefined;
  }
  try {
    const serialized = JSON.stringify(value, null, 2);
    if (!serialized || serialized === "{}" || serialized === "[]") return undefined;
    return truncatePreviewText(serialized, maxChars);
  } catch {
    return truncatePreviewText(String(value), maxChars);
  }
}

export function extractSafeToolImage(
  block:
    | { type?: unknown; data?: unknown; uri?: unknown; url?: unknown; mimeType?: unknown; alt?: unknown }
    | null
    | undefined,
  images: ToolCallImagePreview[],
  textParts: string[]
): boolean {
  if (!block || typeof block !== "object" || block.type !== "image") return false;
  const explicitMime = typeof block.mimeType === "string" ? block.mimeType.trim().toLowerCase() : "";
  if (explicitMime && !SAFE_IMAGE_MIME_RE.test(explicitMime)) {
    textParts.push("[已忽略不支持的图片格式]");
    return true;
  }

  const rawDataField = typeof block.data === "string" ? block.data : "";
  const rawUrlField =
    typeof block.uri === "string" ? block.uri : typeof block.url === "string" ? block.url : "";

  if (rawDataField.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS + 128) {
    textParts.push("[图片（体积过大，已省略预览）]");
    return true;
  }
  if (!rawDataField && rawUrlField.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS + 128) {
    textParts.push("[图片（体积过大，已省略预览）]");
    return true;
  }

  let mimeType = explicitMime === "image/jpg" ? "image/jpeg" : explicitMime || "image/png";
  let cleanBase64 = "";

  const trimmedData = rawDataField.trim();
  if (trimmedData) {
    if (trimmedData.toLowerCase().startsWith("data:")) {
      const match = SAFE_DATA_IMAGE_URL_RE.exec(trimmedData);
      if (!match) {
        textParts.push("[已忽略无效的图片数据]");
        return true;
      }
      mimeType = match[1]!.toLowerCase() === "image/jpg" ? "image/jpeg" : match[1]!.toLowerCase();
      cleanBase64 = match[2]!.replace(/\s+/g, "");
    } else {
      cleanBase64 = trimmedData.replace(/\s+/g, "");
    }
  } else if (rawUrlField.trim()) {
    const trimmedUrl = rawUrlField.trim();
    // Only allow inline raster data: URIs; block remote http(s):// / file:// / svg URIs to prevent SSRF & XSS.
    const match = SAFE_DATA_IMAGE_URL_RE.exec(trimmedUrl);
    if (!match) {
      textParts.push("[图片]");
      return true;
    }
    mimeType = match[1]!.toLowerCase() === "image/jpg" ? "image/jpeg" : match[1]!.toLowerCase();
    cleanBase64 = match[2]!.replace(/\s+/g, "");
  }

  if (!cleanBase64 || cleanBase64.length % 4 === 1 || !SAFE_BASE64_BODY_RE.test(cleanBase64)) {
    textParts.push("[图片]");
    return true;
  }
  if (images.length >= MAX_TOOL_OUTPUT_IMAGES) {
    textParts.push("[图片（已超过预览上限）]");
    return true;
  }
  if (cleanBase64.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_CHARS) {
    textParts.push("[图片（体积过大，已省略预览）]");
    return true;
  }
  const alt = typeof block.alt === "string" && block.alt.trim() ? block.alt.trim() : undefined;
  images.push({
    mimeType,
    dataBase64: cleanBase64,
    ...(alt ? { alt } : {}),
  });
  return true;
}

function extractMcpRawOutputContent(
  rawOutput: unknown,
  textParts: string[],
  images: ToolCallImagePreview[]
): boolean {
  if (!rawOutput || typeof rawOutput !== "object" || Array.isArray(rawOutput)) return false;
  const rec = rawOutput as Record<string, unknown>;
  const resultObj =
    rec.result && typeof rec.result === "object" && !Array.isArray(rec.result)
      ? (rec.result as Record<string, unknown>)
      : null;
  const mcpBlocks = Array.isArray(resultObj?.content)
    ? resultObj.content
    : Array.isArray(rec.content)
      ? rec.content
      : null;
  if (!mcpBlocks) return false;

  let handled = false;
  for (const entry of mcpBlocks) {
    if (!entry || typeof entry !== "object") continue;
    const block = entry as Record<string, unknown>;
    if (block.type === "text" && typeof block.text === "string") {
      handled = true;
      if (block.text.trim()) textParts.push(block.text.trim());
    } else if (block.type === "image") {
      handled = true;
      extractSafeToolImage(block, images, textParts);
    } else if (block.type === "resource" && block.resource && typeof block.resource === "object") {
      const res = block.resource as { text?: unknown; uri?: unknown };
      handled = true;
      if (typeof res.text === "string" && res.text.trim()) textParts.push(res.text.trim());
      else if (typeof res.uri === "string" && res.uri.trim()) textParts.push(`[嵌入资源：${res.uri}]`);
    }
  }
  if (rec.error !== undefined && rec.error !== null) {
    const errText = formatCompactUnknown(rec.error, 600);
    if (errText) {
      handled = true;
      textParts.push(`错误：${errText}`);
    }
  }
  return handled;
}

export function extractToolOutputs(
  content?: acp.ToolCallContent[] | null,
  rawOutput?: unknown
): { outputPreview?: string; diffs?: ToolCallDiffPreview[]; images?: ToolCallImagePreview[] } {
  const textParts: string[] = [];
  const diffs: ToolCallDiffPreview[] = [];
  const images: ToolCallImagePreview[] = [];

  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      if (item.type === "content") {
        const inner = item.content as
          | { type?: unknown; data?: unknown; uri?: unknown; mimeType?: unknown }
          | undefined;
        if (inner && inner.type === "image") {
          extractSafeToolImage(inner, images, textParts);
        } else {
          const text = extractContentBlockText(item.content);
          if (text.trim()) textParts.push(text.trim());
        }
      } else if (item.type === "diff") {
        diffs.push({
          path: item.path,
          oldText: item.oldText != null ? truncatePreviewText(item.oldText, MAX_DIFF_TEXT_CHARS) : null,
          newText: truncatePreviewText(item.newText ?? "", MAX_DIFF_TEXT_CHARS),
        });
      } else if (item.type === "terminal") {
        textParts.push(`[终端输出 #${item.terminalId}]`);
      }
    }
  }

  const parsedMcpRaw =
    textParts.length === 0 && images.length === 0
      ? extractMcpRawOutputContent(rawOutput, textParts, images)
      : false;

  let outputPreview: string | undefined;
  if (textParts.length > 0) {
    outputPreview = truncatePreviewText(textParts.join("\n\n"), MAX_OUTPUT_PREVIEW_CHARS);
  } else if (!parsedMcpRaw) {
    outputPreview = formatCompactUnknown(rawOutput, MAX_OUTPUT_PREVIEW_CHARS);
  }

  return {
    outputPreview,
    diffs: diffs.length > 0 ? diffs : undefined,
    images: images.length > 0 ? images : undefined,
  };
}
