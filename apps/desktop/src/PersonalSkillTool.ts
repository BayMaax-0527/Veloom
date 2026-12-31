import { randomUUID } from "node:crypto";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import type {
  ManagedPersonalSkill,
  PersonalSkillReviewDecision,
  PersonalSkillReviewDraft,
  SessionGoalState,
} from "@veloom/shared/Types.js";
import type { WebContents } from "electron";
import type { MainRuntime } from "./MainRuntime.js";
import { changedPart, preparePersonalSkillDraft, type ReviewContext } from "./PersonalSkillDraft.js";

export { SAVE_PERSONAL_SKILL_TOOL_DEF, SAVE_PERSONAL_SKILL_TOOL_NAME } from "./BaseCapabilityTools.js";

interface PendingPersonalSkillReview {
  rt: MainRuntime;
  sender: WebContents;
  saving?: boolean;
  closed?: boolean;
  loomi: boolean;
  draft: PersonalSkillReviewDraft;
  finish: (result: ApiToolExecResult, reviewed?: boolean) => void;
}

const pendingReviews = new Map<string, PendingPersonalSkillReview>();

export async function resolvePendingPersonalSkillReview(
  rt: MainRuntime,
  requestId: string,
  decision: PersonalSkillReviewDecision,
  sender?: WebContents
): Promise<{ ok: boolean; skill?: ManagedPersonalSkill; error?: string }> {
  const pending = pendingReviews.get(requestId);
  if (!pending || pending.rt !== rt || pending.saving || (sender && sender !== pending.sender)) {
    return { ok: false, error: "该个人技能审阅请求已失效或已完成。" };
  }
  if (!decision.approved) {
    pending.finish({ outputText: "用户已取消保存该个人技能，未写入任何文件。" }, true);
    return { ok: true };
  }
  pending.saving = true;
  try {
    const { draft } = pending;
    const edited = new Map(draft.shards?.map((part) => [part.name, part]));
    const writes = new Set(draft.changedShards);
    for (const part of decision.shards ?? []) {
      if (changedPart(part, edited.get(part.name))) writes.add(part.name);
      edited.set(part.name, part);
    }
    const removeShards = decision.removeShards ?? draft.removeShards;
    const shards = [...edited.values()].filter(
      (part) => !removeShards?.includes(part.name) && (!draft.overwriteManagedId || writes.has(part.name))
    );
    const saved = await rt.configStore.savePersonalSkill({
      name: decision.name ?? draft.name,
      description: decision.description ?? draft.description,
      body: decision.body ?? draft.body,
      kind: draft.kind,
      targetFormat: draft.targetFormat,
      overwriteManagedId: draft.overwriteManagedId,
      shards,
      removeShards,
    });
    pending.finish(
      {
        outputText: JSON.stringify({
          ok: true,
          id: saved.id,
          name: saved.name,
          description: saved.description,
          usage:
            saved.kind === "replication"
              ? `/replay ${saved.name}`
              : `可在后续对话中通过 /${saved.name} 或按需调用该个人技能，也可在「插件 → 技能」中编辑、停用或移入废纸篓。`,
        }),
      },
      true
    );
    await rt.loomCore?.sourceChanged?.("plugin");
    if (saved.kind !== "replication") {
      const runtimeMod = await import("./MainRuntime.js");
      await runtimeMod.closeAllLiveSessions?.(rt, { preserveActiveTurns: true });
    }
    return { ok: true, skill: saved };
  } catch (err) {
    pending.saving = false;
    if (pending.closed) pending.finish({ outputText: "保存未完成，审阅已结束。", isError: true });
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function executeSavePersonalSkillTool(
  rt: MainRuntime,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  replication?: SessionGoalState["replication"],
  onReviewed?: () => void,
  context?: ReviewContext
): Promise<ApiToolExecResult> {
  signal?.throwIfAborted();
  const runtimeMod = await import("./MainRuntimeWorkspace.js");
  const loomi = Boolean(
    context?.loomi &&
      rt.loomCore?.isPopupLoomiSession?.(runtimeMod.resolvePoolEventSession(rt, context.sessionId))
  );
  const win = loomi ? rt.loomiPopup : rt.mainWindow;
  if (!win || win.isDestroyed() || (!loomi && !win.isVisible()))
    return { outputText: "保存个人技能需要在对话窗口中经本人确认，后台任务不可直接保存。", isError: true };
  let draft: PersonalSkillReviewDraft;
  try {
    const result = await preparePersonalSkillDraft(rt, args, replication, context, signal);
    if ("staged" in result) return { outputText: JSON.stringify(result) };
    draft = result;
  } catch (err) {
    signal?.throwIfAborted();
    return { outputText: "保存失败：" + (err instanceof Error ? err.message : String(err)), isError: true };
  }
  signal?.throwIfAborted();
  if (win.isDestroyed()) return { outputText: "窗口已关闭，个人技能保存已取消。" };
  const requestId = `psr-${randomUUID()}`;
  return new Promise<ApiToolExecResult>((resolve) => {
    const onAbort = () => finish({ outputText: "本次个人技能保存已取消，未写入任何文件。" });
    const onWindowClosed = () => finish({ outputText: "窗口已关闭，个人技能保存已取消。" });
    const finish = (result: ApiToolExecResult, reviewed = false) => {
      const pending = pendingReviews.get(requestId);
      if (!pending) return;
      if (!reviewed && pending.saving) {
        pending.closed = true;
        return;
      }
      pendingReviews.delete(requestId);
      signal?.removeEventListener("abort", onAbort);
      if (!win.isDestroyed()) win.off("closed", onWindowClosed);
      if (loomi)
        rt.loomiSkillReviewOpen = [...pendingReviews.values()].some((item) => item.rt === rt && item.loomi);
      if (reviewed) onReviewed?.();
      runtimeMod.sendEvent(rt, {
        type: "personal_skill_review_resolved",
        requestId,
        loomi,
        saved: reviewed && pending.saving === true,
      });
      resolve(result);
    };
    pendingReviews.set(requestId, { rt, sender: win.webContents, loomi, finish, draft });
    signal?.addEventListener("abort", onAbort, { once: true });
    win.once("closed", onWindowClosed);
    if (loomi) rt.loomiSkillReviewOpen = true;
    runtimeMod.sendEvent(rt, { type: "personal_skill_review_request", requestId, draft, loomi });
  });
}
