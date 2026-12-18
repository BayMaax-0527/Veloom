import { createHash } from "node:crypto";
import type * as acp from "@agentclientprotocol/sdk";
import type { PromptAttachment } from "@veloom/shared/Types.js";
import { inlineVersion, type DocumentVersion } from "./DocumentPromptAccess.js";

interface PromptMaterial extends DocumentVersion {
  label: string;
  text: string;
}

interface PromptImage extends DocumentVersion {
  imageIndex: number;
  imageId: string;
  source: "user" | "document";
  label: string;
  page?: number;
  mimeType: string;
  dataBase64: string;
}

const imageKey = "io.veloom/image";
const materialKey = "io.veloom/material";

export function materialBlock({ text, ...ref }: PromptMaterial): acp.ContentBlock {
  return { type: "text", text, _meta: { [materialKey]: ref } };
}

export function imageBlock({ dataBase64, mimeType, ...ref }: PromptImage): acp.ContentBlock {
  return { type: "image", mimeType, data: dataBase64, _meta: { [imageKey]: ref } };
}

export function imageRef(source: DocumentVersion, imageIndex: number, dataBase64: string) {
  const digest = createHash("sha256").update(dataBase64, "base64").digest("hex");
  return {
    sourceId: source.sourceId,
    revision: source.revision,
    imageIndex,
    imageId: `${source.sourceId}:${imageIndex}:${digest}`,
  };
}

export function explicitImage(item: PromptAttachment, mimeType: string, dataBase64: string): PromptImage {
  const ref = item.documentRef ?? inlineVersion(item, dataBase64, "base64");
  return {
    ...imageRef(ref, 1, dataBase64),
    source: "user",
    mimeType,
    dataBase64,
    label: item.relativePath || item.name,
  };
}

/** Material blocks are ordinary text in ACP. API transports receive them
 * separately so a provider limit can never slice the user's own instructions. */
export function promptText(blocks: acp.ContentBlock[]) {
  return blocks
    .flatMap((block) => (block.type === "text" && !block._meta?.[materialKey] ? [block.text] : []))
    .join("\n\n");
}

export function promptMaterials(blocks: acp.ContentBlock[]): PromptMaterial[] {
  return blocks.flatMap((block) => {
    if (block.type !== "text") return [];
    const ref = block._meta?.[materialKey] as Omit<PromptMaterial, "text"> | undefined;
    return ref ? [{ ...ref, text: block.text }] : [];
  });
}

export function promptImages(blocks: acp.ContentBlock[]): PromptImage[] {
  return blocks.flatMap((block, index) => {
    if (block.type !== "image") return [];
    const ref = block._meta?.[imageKey] as Omit<PromptImage, "dataBase64" | "mimeType"> | undefined;
    if (!ref)
      return [explicitImage({ kind: "image", name: "图片", id: String(index) }, block.mimeType, block.data)];
    return [{ ...ref, mimeType: block.mimeType, dataBase64: block.data }];
  });
}
