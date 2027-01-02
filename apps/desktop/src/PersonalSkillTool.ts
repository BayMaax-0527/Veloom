import { createHash, randomUUID } from "node:crypto";
import type { ApiToolExecResult } from "@veloom/acp-gateway";
import type {
  ManagedPersonalSkill,
  PersonalSkillReviewDecision,
  PersonalSkillReviewDraft,
  SessionGoalState,
} from "@veloom/shared/Types.js";
import type { WebContents } from "electron";
import type { MainRuntime } from "./MainRuntime.js";
import type { RehearsalResult } from "./RehearsalTypes.js";
import {
  changedPart,
  preparePersonalSkillDraft,
  type ReviewContext,
  ruleRevision,
} from "./PersonalSkillDraft.js";

export { SAVE_PERSONAL_SKILL_TOOL_DEF, SAVE_PERSONAL_SKILL_TOOL_NAME } from "./BaseCapabilityTools.js";

interface PendingPersonalSkillReview {
  rt: MainRuntime;
  sender: WebContents;
  saving?: boolean;
  closed?: boolean;
  loomi: boolean;
  draft: PersonalSkillReviewDraft;
  context?: ReviewContext;
  signal?: AbortSignal;
  finish: (result: ApiToolExecResult, reviewed?: boolean, staged?: boolean) => void;
}

const pendingReviews = new Map<string, PendingPersonalSkillReview>();

// An edit made in the review belongs to the user. Keep approval outside the
// model-writable scratch directory, and only reuse it for this exact version.
const editedReviews = new Map<
  string,
  { version: string; changes: string[]; rehearsal: Pick<RehearsalResult, "files" | "primaryFile"> }
>();
function reviewKey(context: ReviewContext) {
  return JSON.stringify([context.sessionId, context.runId]);
}

export function editedReviewPrompt(sessionId: string, runId: string) {
  const edited = editedReviews.get(reviewKey({ sessionId, runId }));
  if (!edited) return;
  return [
    "用户已修改并确认这份对照表，尚未入库。以 .personal-skill-draft.json 中的用户稿为准，保留其增删。",
    "用户改动位置及对应的独立彩排文件：" +
      JSON.stringify({ changes: edited.changes, files: edited.rehearsal.files }),
    edited.rehearsal.primaryFile
      ? "核实受影响的下游结果后，用 veloom_save_personal_skill 传 {} 保存原样，无需再次审阅。若生成有误，沿用本表重试。"
      : "当前材料尚无可核对的主成品。请沿用用户稿和当前材料完成独立彩排。",
  ].join("\n");
}

export function forgetEditedReview(sessionId: string, runId: string) {
  editedReviews.delete(reviewKey({ sessionId, runId }));
}

function reviewedVersion(draft: Partial<PersonalSkillReviewDraft>) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        draft.name?.trim(),
        draft.description?.trim(),
        draft.kind,
        draft.targetFormat,
        draft.overwriteManagedId,
        draft.body,
        draft.shards?.map((s) => [s.name, s.title, s.contentMarkdown]) ?? [],
      ])
    )
    .digest("hex");
}

export async function resolvePendingPersonalSkillReview(
  rt: MainRuntime,
  requestId: string,
  decision: PersonalSkillReviewDecision,
  sender?: WebContents
): Promise<{ ok: boolean; skill?: ManagedPersonalSkill; error?: string }> {
  const pending = pendingReviews.get(requestId);
  if (!pending || pending.rt !== rt || pending.saving || (sender && sender !== pending.sender)) {
    return { ok: false, error: "该审阅请求已失效或已完成。" };
  }
  if (!decision.approved) {
    if (pending.context) {
      editedReviews.delete(reviewKey(pending.context));
      await pending.context.retireDraft?.().catch(() => {});
    }
    pending.finish({ outputText: "用户已取消保存，未写入任何文件。" }, true);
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
    const shards = [...edited.values()].filter((part) => !removeShards?.includes(part.name));
    const reviewed = {
      ...draft,
      name: decision.name ?? draft.name,
      description: decision.description ?? draft.description,
      body: decision.body ?? draft.body,
      shards,
      removeShards,
    };
    const { context } = pending;
    if (context?.rehearse && context.rehearsalInputs && ruleRevision(reviewed) !== ruleRevision(draft)) {
      // Return the edited rehearsal to the original model. Only it has both
      // the reference deliverable and the evidence needed to compare the two.
      const result = await preparePersonalSkillDraft(
        rt,
        {
          name: reviewed.name,
          description: reviewed.description,
          referenceMarkdown: reviewed.body,
          targetFormat: reviewed.targetFormat,
          overwriteManagedId: reviewed.overwriteManagedId,
          shards,
          removeShards,
          rehearse: context.rehearsalInputs,
        },
        { mode: "replicate" },
        context,
        pending.signal
      );
      pending.signal?.throwIfAborted();
      if (pending.closed) throw new Error("审阅窗口已关闭。");
      if (!("staged" in result) || !result.rehearsal)
        throw new Error("请核对修改后的核心逻辑和参考参数，尚未完成独立彩排。");
      const changes = [
        ...(reviewed.body !== draft.body ? ["核心复刻逻辑"] : []),
        ...shards
          .filter((part) =>
            changedPart(
              part,
              draft.shards?.find((s) => s.name === part.name)
            )
          )
          .map((s) => s.name),
        ...(removeShards ?? []),
      ];
      editedReviews.set(reviewKey(context), {
        version: reviewedVersion(reviewed),
        changes,
        rehearsal: { files: result.rehearsal.files, primaryFile: result.rehearsal.primaryFile },
      });
      const next = editedReviewPrompt(context.sessionId, context.runId!);
      pending.finish(
        {
          outputText: JSON.stringify({ ...result, next }),
        },
        false,
        true
      );
      return { ok: true };
    }
    pending.signal?.throwIfAborted();
    if (pending.closed) throw new Error("审阅窗口已关闭。");
    const saved = await rt.configStore.savePersonalSkill({
      name: decision.name ?? draft.name,
      description: decision.description ?? draft.description,
      body: decision.body ?? draft.body,
      kind: draft.kind,
      targetFormat: draft.targetFormat,
      overwriteManagedId: draft.overwriteManagedId,
      shards: draft.overwriteManagedId ? shards.filter((part) => writes.has(part.name)) : shards,
      removeShards,
    });
    if (context) {
      editedReviews.delete(reviewKey(context));
      await context.retireDraft?.().catch(() => {});
    }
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
  // Hiding an interactive chat does not turn it into a scheduler run. A pending
  // review still belongs to its initiating window and requires the user's decision.
  if (!win || win.isDestroyed() || (!loomi && !replication && !win.isVisible()))
    return { outputText: "保存需要在对话窗口中经本人确认，后台任务不可直接保存。", isError: true };
  let draft: PersonalSkillReviewDraft;
  try {
    const result = await preparePersonalSkillDraft(rt, args, replication, context, signal);
    if ("staged" in result) {
      if (context?.staged && context.runId) {
        const key = reviewKey(context);
        const prior = editedReviews.get(key);
        if (prior && prior.version === reviewedVersion(context.staged)) {
          if (result.rehearsal)
            prior.rehearsal = { files: result.rehearsal.files, primaryFile: result.rehearsal.primaryFile };
          else if (!context.staged.generatedRevision) prior.rehearsal = { files: [] };
          return {
            outputText: JSON.stringify({
              ...result,
              next: editedReviewPrompt(context.sessionId, context.runId),
            }),
          };
        }
        editedReviews.delete(key);
      }
      return { outputText: JSON.stringify(result) };
    }
    draft = result;
  } catch (err) {
    signal?.throwIfAborted();
    return { outputText: "保存失败：" + (err instanceof Error ? err.message : String(err)), isError: true };
  }
  signal?.throwIfAborted();
  if (win.isDestroyed()) return { outputText: "窗口已关闭，保存已取消。" };
  const requestId = `psr-${randomUUID()}`;
  return new Promise<ApiToolExecResult>((resolve) => {
    const wc = win.webContents;
    const onAbort = () => finish({ outputText: "本次保存已取消，未写入任何文件。" });
    const onWindowClosed = () => finish({ outputText: "窗口已关闭，保存已取消。" });
    const onRendererReloaded = () => finish({ outputText: "窗口已刷新或重载，保存审阅已取消。" });
    const onDidStartNav = (_event: unknown, _url: string, isInPlace?: boolean, isMainFrame?: boolean) => {
      if (isMainFrame !== false && !isInPlace) {
        onRendererReloaded();
      }
    };
    const finish = (result: ApiToolExecResult, reviewed = false, staged = false) => {
      const pending = pendingReviews.get(requestId);
      if (!pending) return;
      if (!reviewed && !staged && pending.saving) {
        pending.closed = true;
        return;
      }
      pendingReviews.delete(requestId);
      signal?.removeEventListener("abort", onAbort);
      if (!win.isDestroyed()) win.off("closed", onWindowClosed);
      if (wc && !wc.isDestroyed?.()) {
        wc.off?.("did-start-navigation", onDidStartNav);
        wc.off?.("render-process-gone", onRendererReloaded);
      }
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
    pendingReviews.set(requestId, { rt, sender: wc, loomi, finish, draft, context, signal });
    signal?.addEventListener("abort", onAbort, { once: true });
    win.once("closed", onWindowClosed);
    wc?.on?.("did-start-navigation", onDidStartNav);
    wc?.once?.("render-process-gone", onRendererReloaded);
    if (context?.rehearsalInputs) {
      const approved = editedReviews.get(reviewKey(context));
      if (approved?.version === reviewedVersion(draft)) {
        void resolvePendingPersonalSkillReview(rt, requestId, { approved: true }).then((result) => {
          if (!result.ok) finish({ isError: true, outputText: result.error ?? "保存对照表失败。" });
        });
        return;
      }
      editedReviews.delete(reviewKey(context));
    }
    if (loomi) rt.loomiSkillReviewOpen = true;
    runtimeMod.sendEvent(rt, { type: "personal_skill_review_request", requestId, draft, loomi });
  });
}
