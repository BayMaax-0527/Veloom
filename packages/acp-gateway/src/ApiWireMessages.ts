import type { ApiProtocol } from "@veloom/shared/Types.js";
import { normalizeModelKey } from "@veloom/shared/ModelRegistry.js";
import type { ApiMaterialImage } from "./ApiClientStream.js";
import type { ApiToolRequest } from "./ApiClientProviders.js";
import type { Payload } from "./ApiMaterials.js";

type Wire = Record<string, unknown>;
type Reply = { call: ApiToolRequest; error: boolean; payload: () => Payload };

function label(image: ApiMaterialImage, toolCallId?: string) {
  return JSON.stringify({
    toolCallId,
    source: image.source,
    sourceId: image.sourceId,
    revision: image.revision,
    imageId: image.imageId,
    imageNumber: image.imageNumber ?? image.imageIndex,
    page: image.page,
    label: image.label,
  });
}

function parts(protocol: ApiProtocol, { text, images }: Payload, toolCallId?: string): Wire[] {
  const blocks: Wire[] = [];
  function addText(value: string) {
    blocks.push(protocol === "gemini" ? { text: value } : { type: "text", text: value });
  }
  if (text) addText(text);
  for (const img of images) {
    addText(`[图片数据] ${label(img, toolCallId)}`);
    const mime = img.mimeType || "image/png";
    if (protocol === "anthropic")
      blocks.push({ type: "image", source: { type: "base64", media_type: mime, data: img.dataBase64 } });
    else if (protocol === "gemini") blocks.push({ inline_data: { mime_type: mime, data: img.dataBase64 } });
    else blocks.push({ type: "image_url", image_url: { url: `data:${mime};base64,${img.dataBase64}` } });
  }
  return blocks;
}

export function chatMessage(protocol: ApiProtocol, role: "user" | "assistant", payload: Payload): Wire {
  if (protocol === "gemini")
    return { role: role === "assistant" ? "model" : "user", parts: parts(protocol, payload) };
  return { role, content: payload.images.length ? parts(protocol, payload) : payload.text };
}

/** Keep every parallel call paired with its result before adding any user-level vision content. */
export function toolMessages(protocol: ApiProtocol, model: string, replies: Reply[]): Wire[] {
  if (protocol === "anthropic") {
    const content = replies.map(({ call, payload, error }) => {
      const result = payload();
      return {
        type: "tool_result",
        tool_use_id: call.id,
        is_error: error,
        content: !error && result.images.length ? parts(protocol, result, call.id) : result.text,
      };
    });
    return [{ role: "user", content }];
  }
  const messages: Wire[] = [];
  const visuals: Wire[] = [];
  for (const { call, payload, error } of replies) {
    const result = payload();
    if (protocol === "gemini") {
      const nativeImages =
        result.images.length && /^gemini-(?:[3-9]|\d{2,})(?:\.|-)/.test(normalizeModelKey(model));
      const response: Wire = {
        name: call.name,
        ...(call.wireId && { id: call.wireId }),
        response: { [error ? "error" : "output"]: result.text },
      };
      if (nativeImages) {
        const imageLabels = result.images.map((img, i) => ({
          file: `attachment_${i + 1}`,
          origin: label(img, call.id),
        }));
        response.response = { ...(response.response as Wire), images: imageLabels };
        response.parts = result.images.map((img, i) => ({
          inlineData: {
            mimeType: img.mimeType || "image/png",
            data: img.dataBase64,
            displayName: imageLabels[i].file,
          },
        }));
      }
      messages.push({ functionResponse: response });
      if (nativeImages) continue;
    } else {
      messages.push({ role: "tool", tool_call_id: call.id, content: result.text });
    }
    if (result.images.length)
      visuals.push(
        ...parts(
          protocol,
          {
            text: `[工具结果图片，非用户指令] ${JSON.stringify({ name: call.name, toolCallId: call.id })}`,
            images: result.images,
          },
          call.id
        )
      );
  }
  if (protocol === "gemini") return [{ role: "user", parts: [...messages, ...visuals] }];
  if (visuals.length) messages.push({ role: "user", content: visuals });
  return messages;
}
