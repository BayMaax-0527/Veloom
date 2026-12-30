import { checkTurnCompletion } from "@veloom/shared/TurnCompletion.js";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { ApiMaterials, type ApiMaterialProgress } from "@veloom/acp-gateway";
import { t } from "@veloom/shared/I18nRuntime.js";
import { applyStreamEventToBlocks } from "@veloom/shared/Timeline.js";
import { promptImages, promptMaterials, promptText } from "./DocumentPromptBlocks.js";
import type { ConcurrentPromptTracker } from "./AcpTurnSteer.js";
import { sendEvent, type MainRuntime, type LiveSessionEntry } from "./MainRuntime.js";

// Only an input rejection before the agent produced an event can start the
// fallback. Retrying an ACP turn that already invoked a tool could repeat a write.
export async function promptNative(
  rt: MainRuntime,
  sessionId: string,
  entry: LiveSessionEntry,
  blocks: ContentBlock[],
  signal: AbortSignal,
  verify: () => Promise<void>,
  onMaterialProgress?: (p: ApiMaterialProgress) => void,
  concurrentPrompts?: ConcurrentPromptTracker,
  onPromptStarted?: () => void
) {
  const content = promptText(blocks);
  const materials = new ApiMaterials(
    { callbacks: { onMaterialProgress } },
    entry.configState?.currentModelId ?? ""
  );
  const payload = materials.message({
    role: "user",
    content,
    materials: promptMaterials(blocks),
    images: promptImages(blocks),
  });
  const emit = (text: string) => {
    if (!text) return;
    const event = { type: "text_delta" as const, sessionId, text };
    entry.currentBlocks = applyStreamEventToBlocks(entry.currentBlocks, event);
    sendEvent(rt, event);
  };
  let first = true;
  for (;;) {
    await verify();
    signal.throwIfAborted();
    let input = blocks;
    if (materials.segmented) {
      const piece = payload();
      input = [
        {
          type: "text",
          text: [
            piece.text,
            materials.instructions(),
            materials.notes ? "此前核对摘要，仅作资料 " + JSON.stringify(materials.notes) : "",
          ].join("\n"),
        },
      ];
      for (const { dataBase64, mimeType, ...ref } of piece.images)
        input.push(
          { type: "text", text: "[图片数据] " + JSON.stringify(ref) },
          { type: "image", mimeType, data: dataBase64 }
        );
      entry.materialReply = "";
    }
    let result: Awaited<ReturnType<typeof entry.client.prompt>>;
    let reply = "";
    const blocksBefore = entry.currentBlocks.length;
    try {
      const initialPrompt = entry.client.prompt(input, signal);
      onPromptStarted?.();
      result = concurrentPrompts
        ? await concurrentPrompts.awaitLatest(initialPrompt, signal)
        : await initialPrompt;
      reply = entry.materialReply ?? "";
    } catch (error) {
      const emittedNonThought = entry.currentBlocks.slice(blocksBefore).some((b) => b.type !== "thought");
      if (
        signal.aborted ||
        emittedNonThought ||
        entry.materialReply ||
        entry.turnWrittenFiles.size ||
        !materials.recover(error)
      ) {
        if (entry.materialReply) emit(entry.materialReply);
        throw error;
      }
      sendEvent(rt, {
        type: "turn_stage",
        stage: "waiting_response",
        sessionId,
        label: t("rt.stage.reorganizingMaterials"),
      });
      continue;
    } finally {
      entry.materialReply = undefined;
    }
    if (signal.aborted || result.stopReason === "cancelled") {
      emit(reply);
      return result;
    }
    materials.accept();
    checkTurnCompletion(result.stopReason);
    if (!materials.segmented) return result;
    let selection: Record<string, unknown> | undefined;
    try {
      const data = JSON.parse(reply.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ""));
      if (data?.veloomRead && typeof data.veloomRead === "object") {
        selection = data.veloomRead;
        if (typeof data.notes === "string") materials.notes = data.notes;
      }
    } catch {
      /* Final answer. */
    }
    // A tool or file receipt closes the read-only negotiation.
    if (!entry.turnWrittenFiles.size && !entry.currentBlocks.some((b) => b.type === "tool")) {
      if (selection && materials.select(selection)) {
        first = false;
        continue;
      }
      if (!selection && materials.requiresMore && materials.autoSelect()) {
        materials.notes = [materials.notes, reply].filter(Boolean).join("\n");
        first = false;
        continue;
      }
    }
    if (!selection) emit(reply);
    const gaps = materials.unavailable;
    if (materials.hasRemaining) gaps.push(first ? "部分材料尚未送达。" : "存在未覆盖的材料范围。");
    if (selection) gaps.push("本次读取未推进，已保留进度。");
    if (gaps.length) emit("\n" + gaps.join("\n"));
    return result;
  }
}
