import { randomUUID } from "node:crypto";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import type { ManagedPersonalSkill } from "@veloom/shared/Types.js";
import { detectPersonalSkillSensitiveRisks } from "../../../packages/config-store/src/StorePersonalSkills.js";
import type { MainRuntime } from "./MainRuntime.js";
export { SAVE_PERSONAL_SKILL_TOOL_DEF, SAVE_PERSONAL_SKILL_TOOL_NAME } from "./BaseCapabilityTools.js";

const MAX_PERSONAL_SKILL_BODY_BYTES = 32 * 1024;

export interface PersonalSkillReviewDecision {
  approved: boolean;
  name?: string;
  description?: string;
  body?: string;
}

interface PendingPersonalSkillReview {
  rt: MainRuntime;
  finish: (result: ApiToolExecResult) => void;
  cleanup: () => void;
}

const pendingReviews = new Map<string, PendingPersonalSkillReview>();

export async function resolvePendingPersonalSkillReview(
  rt: MainRuntime,
  requestId: string,
  decision: PersonalSkillReviewDecision
): Promise<{ ok: boolean; skill?: ManagedPersonalSkill; error?: string }> {
  const pending = pendingReviews.get(requestId);
  if (!pending || pending.rt !== rt) {
    return { ok: false, error: "该个人技能审阅请求已失效或已完成。" };
  }
  const runtimeMod = await import("./MainRuntime.js");
  if (!decision.approved) {
    pending.cleanup();
    runtimeMod.sendEvent?.(rt, { type: "personal_skill_review_resolved", requestId });
    pending.finish({ outputText: "用户已取消保存该个人技能，未写入任何文件。" });
    return { ok: true };
  }

  const name = (decision.name ?? "").trim();
  const description = (decision.description ?? "").trim();
  const body = (decision.body ?? "").trim();
  try {
    const saved = await rt.configStore.savePersonalSkill({ name, description, body });
    await rt.loomCore?.sourceChanged?.("plugin");
    await runtimeMod.closeAllLiveSessions?.(rt, { preserveActiveTurns: true });
    pending.cleanup();
    runtimeMod.sendEvent?.(rt, { type: "personal_skill_review_resolved", requestId });
    pending.finish({
      outputText: JSON.stringify({
        ok: true,
        id: saved.id,
        name: saved.name,
        description: saved.description,
        usage: `可在后续对话中通过 /${saved.name} 或按需调用该个人技能，也可在「插件 → 技能」中编辑、停用或移入废纸篓。`,
      }),
    });
    return { ok: true, skill: saved };
  } catch (err) {
    // Keep the review modal open on recoverable validation / name-conflict errors so the user can edit and retry.
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function executeSavePersonalSkillTool(
  rt: MainRuntime,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<ApiToolExecResult> {
  signal?.throwIfAborted();
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const description = typeof args.description === "string" ? args.description.trim() : "";
  const body = typeof args.stepsMarkdown === "string" ? args.stepsMarkdown.trim() : "";
  if (!name || name.length > 64) {
    return { outputText: "保存失败：技能名称不能为空且不超过 64 个字符。", isError: true };
  }
  if (!description || description.length > 220) {
    return { outputText: "保存失败：技能简介不能为空且不超过 220 个字符。", isError: true };
  }
  if (!body || body.length < 16) {
    return { outputText: "保存失败：技能步骤正文过短，请整理清楚适用条件、步骤与输出规范。", isError: true };
  }
  if (Buffer.byteLength(body, "utf8") > MAX_PERSONAL_SKILL_BODY_BYTES) {
    return {
      outputText: "保存失败：技能步骤正文超过 32 KiB 上限，请精简为可复用步骤后再保存。",
      isError: true,
    };
  }

  const win = rt.mainWindow;
  if (!win || win.isDestroyed() || !win.isVisible()) {
    return {
      outputText: "保存个人技能需要在主窗口中经本人确认，后台任务不可直接保存。",
      isError: true,
    };
  }

  const risks = detectPersonalSkillSensitiveRisks(`${name}\n${description}\n${body}`);
  const requestId = `psr-${randomUUID()}`;
  const runtimeMod = await import("./MainRuntime.js");

  return new Promise<ApiToolExecResult>((resolve) => {
    let settled = false;
    const onAbort = () => {
      cleanup();
      runtimeMod.sendEvent?.(rt, { type: "personal_skill_review_resolved", requestId });
      finish({ outputText: "本次个人技能保存已取消，未写入任何文件。" });
    };
    const onWindowClosed = () => {
      cleanup();
      finish({ outputText: "主窗口已关闭，个人技能保存已取消。" });
    };
    const cleanup = () => {
      pendingReviews.delete(requestId);
      signal?.removeEventListener("abort", onAbort);
      if (!win.isDestroyed()) win.off("closed", onWindowClosed);
    };
    const finish = (result: ApiToolExecResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    pendingReviews.set(requestId, { rt, finish, cleanup });
    signal?.addEventListener("abort", onAbort, { once: true });
    win.once("closed", onWindowClosed);

    runtimeMod.sendEvent?.(rt, {
      type: "personal_skill_review_request",
      requestId,
      draft: { name, description, body, risks },
    });
  });
}
