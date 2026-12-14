import type { PromptAttachment } from "./Types.js";
import { documentId, validLibraryPin } from "./LibraryAccess.js";

/** Bind an explicit selection to the destination and grant observed by the composer. */
export interface MatterTurnTarget {
  projectId: string;
  providerId: string;
  modelId: string | null;
  scopeRevision: number;
  instanceId?: string;
}

/** An explicit Loom selection grants one lookup, never trust in the renderer's cached contents. */
export function matterAttachmentHandle(item: PromptAttachment): PromptAttachment {
  if (item.kind !== "loom_note") return item;
  if (item.library !== undefined || (typeof item.id === "string" && item.id.startsWith("loom2:doc:"))) {
    const pin = item.library;
    if (
      typeof item.id !== "string" ||
      !item.id.startsWith("loom2:") ||
      !documentId.test(item.id.slice(6)) ||
      item.brief !== undefined ||
      !validLibraryPin(pin)
    )
      throw new Error("文档引用无效，请重新选择");
    const { revision, anchor, paragraphRevision, digest } = pin;
    return {
      kind: "loom_note",
      id: item.id,
      name: anchor ? "脉络段落" : "脉络文档",
      library: anchor ? { revision, anchor, paragraphRevision, digest } : { revision },
    };
  }
  if (item.brief !== undefined) {
    const { signal, scope, revision, position } = item.brief;
    if (
      typeof signal !== "string" ||
      !/^[a-f0-9]{32}$/.test(signal) ||
      ![scope, revision, position].every((n) => Number.isSafeInteger(n) && n > 0) ||
      position > 2000
    )
      throw new Error("简报引用无效，请重新选择");
    return { kind: "loom_note", id: item.id, name: "脉络事项", brief: { signal, scope, revision, position } };
  }
  return { kind: "loom_note", id: item.id, name: "脉络事项" };
}

/** A single context can support multiple independently selected numbered duties. */
export function matterSelectionKey(item: Pick<PromptAttachment, "id" | "brief">) {
  return item.brief ? briefSignalKey(item.id, item.brief.signal) : item.id;
}

export const briefSignalKey = (id: string, signal: string) => JSON.stringify([id, signal]);

export const hasBrief = (items: readonly PromptAttachment[]) =>
  items.some((item) => item.kind === "loom_note" && item.brief !== undefined);

/** A numbered instruction cannot inherit another attachment, workspace or tool permission. */
export function briefTurnIssue(items: readonly PromptAttachment[], providerId: string) {
  if (!hasBrief(items)) return;
  if (!providerId.startsWith("api:")) return "简报对话仅支持直连 API 模型，请先切换到 API 引擎后再发送。";
  if (
    items.some((item) => item.kind !== "loom_note" || !item.brief) ||
    new Set(items.map((item) => item.brief?.signal)).size !== items.length ||
    new Set(items.map((item) => item.brief?.position)).size !== items.length ||
    new Set(items.map((item) => item.brief?.scope)).size !== 1
  )
    return "简报对话只处理本次选中的事项，请移除其他附件后再发送。";
}
