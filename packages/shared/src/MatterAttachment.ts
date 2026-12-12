import type { PromptAttachment } from "./Types.js";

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
  return { kind: "loom_note", id: item.id, name: "脉络事项" };
}
