import { isDeepStrictEqual } from "node:util";
import { extractApiProfileId, isApiProviderId } from "../../../packages/acp-gateway/src/Index.js";
import {
  matterAttachmentHandle,
  matterSelectionKey,
  type MatterTurnTarget,
} from "../../../packages/shared/src/MatterAttachment.js";
import { chatContexts } from "../../../packages/shared/src/LibraryAccess.js";
import type {
  ApiProviderProfile,
  PromptAttachment,
  SessionRecord,
} from "../../../packages/shared/src/Types.js";
import { formatMatterReference } from "./ChatAttachments.js";
import { libraryReference } from "./ChatLibrary.js";
import type { LiveSessionEntry, MainRuntime } from "./MainRuntime.js";

export interface ChatMatterReferences {
  prompt(id: string): string;
  briefLabel(id: string): string | undefined;
  assertCurrent(): Promise<void>;
  guard(send: typeof fetch): typeof fetch;
}

const changed = "该事项的依据已变化，请重新选择资料";
const targetChanged = "对话模型或配置已变更，请确认当前模型后重新发送";
const modelMismatch = "引擎未确认所选模型，已停止发送资料";

async function readProfile(rt: MainRuntime, id: string) {
  const profiles = await rt.configStore.listApiProfiles().catch(() => {
    throw new Error("无法核实对话模型配置");
  });
  const profile = profiles.find((p) => p.id === id && p.enabled);
  if (!profile) throw new Error("所选对话模型配置已停用或移除");
  if (profile.credentialsUnavailable) throw new Error("所选对话模型的凭据无法读取，请在模型设置中检查");
  // The general API client accepts blank addresses as a request for a public default endpoint.
  // Matter text must never leave a configured instance that way. Keyless servers are valid.
  if (!profile.baseUrl.trim()) throw new Error("请在模型设置中填写所选服务地址");
  return profile;
}

function pinAcp(
  rt: MainRuntime,
  id: string,
  entry: LiveSessionEntry,
  provider: string,
  requested: string | null
) {
  const { client, effectiveLaunchSignature, projectPath } = entry;
  const instance = client.sessionId;
  const model = requested ?? entry.configState?.currentModelId ?? null;
  return () => {
    if (
      (rt.liveSessions && (rt.liveSessions.get(id) !== entry || !instance || !client.isConnected)) ||
      entry.providerId !== provider ||
      (entry.configState && entry.configState.providerId !== provider) ||
      entry.client !== client ||
      client.sessionId !== instance ||
      entry.projectPath !== projectPath ||
      entry.effectiveLaunchSignature !== effectiveLaunchSignature
    )
      throw new Error(targetChanged);
    if ((entry.configState?.currentModelId ?? null) !== model) throw new Error(modelMismatch);
  };
}

export interface MatterDestination {
  target?: Readonly<MatterTurnTarget>;
  scopeRevision?: number;
  instance?: Pick<MatterTurnTarget, "providerId" | "instanceId">;
  profile?: ApiProviderProfile;
  session(): SessionRecord;
  assertCurrent(): Promise<void>;
  guard(send: typeof fetch): typeof fetch;
  bindAcp(entry: LiveSessionEntry): () => void;
}

/** Bind the user-selected destination before waiting for any pending configuration or startup.
 * This is per turn. A deliberate later resend can use a newly selected model. */
export async function bindMatterDestination(
  rt: MainRuntime,
  id: string,
  retry: boolean,
  expected?: MatterTurnTarget,
  targetOverride?: {
    providerId: import("../../../packages/shared/src/Types.js").ProviderId;
    modelId: string | null;
    thoughtLevel?: string | null;
    modeId?: string | null;
  }
): Promise<MatterDestination> {
  const session = rt.db.getSession(id);
  if (!session) throw new Error("会话不存在");
  const dbProviderId = session.providerId;
  const dbModelId = session.modelId;
  const projectId = session.projectId;
  const providerId = targetOverride?.providerId ?? dbProviderId;
  const modelId = targetOverride ? targetOverride.modelId : dbModelId;
  if (
    expected !== undefined &&
    (!expected ||
      expected.projectId !== projectId ||
      expected.providerId !== providerId ||
      (expected.modelId !== null && (typeof expected.modelId !== "string" || !expected.modelId.trim())) ||
      (modelId !== null && expected.modelId !== modelId) ||
      !Number.isSafeInteger(expected.scopeRevision) ||
      expected.scopeRevision < 0)
  ) {
    throw new Error(targetChanged);
  }
  const scopeRevision = expected?.scopeRevision;
  const initial = rt.liveSessions?.get(id);
  // A retry intentionally replaces its ACP instance. Its visible model still matters, even
  // when the session has no explicit override and the live CLI supplied the default.
  const liveModel =
    initial?.providerId === providerId && initial.client.isConnected
      ? initial.configState.currentModelId
      : null;
  const requested = expected?.modelId ?? modelId ?? liveModel;
  const verifyInitial =
    !retry && initial?.client.isConnected ? pinAcp(rt, id, initial, providerId, requested) : undefined;
  const pending = rt.sessionConfigUpdates.get(id);
  const [profile] = await Promise.all([
    isApiProviderId(providerId)
      ? readProfile(rt, extractApiProfileId(providerId)).then((p) => structuredClone(p))
      : undefined,
    pending?.catch(() => {
      throw new Error(targetChanged);
    }),
  ]);
  const effective = (p: ApiProviderProfile) => modelId || p.defaultModel || p.models[0];
  if (profile && (!effective(profile)?.trim() || (requested && effective(profile) !== requested))) {
    throw new Error(modelMismatch);
  }

  function assertSession() {
    const current = rt.db.getSession(id);
    const updating = rt.sessionConfigUpdates.get(id);
    if (
      !current ||
      current.projectId !== projectId ||
      current.providerId !== dbProviderId ||
      current.modelId !== dbModelId ||
      (updating && updating !== pending)
    )
      throw new Error(targetChanged);
    return targetOverride
      ? {
          ...current,
          providerId: targetOverride.providerId,
          modelId: targetOverride.modelId,
          thoughtLevel: targetOverride.thoughtLevel ?? null,
          modeId: targetOverride.modeId ?? null,
        }
      : current;
  }
  async function assertCurrent() {
    if (profile) {
      const latest = await readProfile(rt, profile.id);
      if (
        latest.protocol !== profile.protocol ||
        latest.baseUrl !== profile.baseUrl ||
        effective(latest) !== effective(profile) ||
        latest.apiKey !== profile.apiKey ||
        !isDeepStrictEqual(latest.headers ?? {}, profile.headers ?? {})
      )
        throw new Error(targetChanged);
    }
    assertSession();
  }
  assertSession();
  return {
    target: expected && { ...expected },
    scopeRevision,
    instance: expected && profile ? { providerId, instanceId: expected.instanceId } : undefined,
    profile,
    session: assertSession,
    assertCurrent,
    guard(send) {
      return async (url, init) => {
        await assertCurrent();
        assertSession();
        init?.signal?.throwIfAborted();
        return send(url, { ...init, redirect: "error" });
      };
    },
    bindAcp(entry) {
      verifyInitial?.();
      const { acpSessionId } = assertSession();
      // A staged retry records the new ACP session ID only after its response is accepted.
      if (
        (!retry && acpSessionId && entry.client.sessionId !== acpSessionId) ||
        (entry.projectPath && rt.db.getProject(projectId)?.path !== entry.projectPath)
      )
        throw new Error(targetChanged);
      const verify = pinAcp(rt, id, entry, providerId, requested);
      verify();
      // Keep this final check synchronous with client.prompt, after every asynchronous read.
      return () => {
        if (assertSession().acpSessionId !== acpSessionId) throw new Error(targetChanged);
        verify();
      };
    },
  };
}

/**
 * Bind all selections to one authorized view before recording the user's message.
 * The snapshot is private to this turn. Recheck its exact outgoing text before each send,
 * including API tool rounds, transport retries and context-overflow retries.
 */
export async function prepareChatMatters(
  rt: MainRuntime,
  attachments: readonly PromptAttachment[],
  destination?: MatterDestination,
  question = ""
): Promise<ChatMatterReferences | undefined> {
  const refs = attachments.filter((a) => a.kind === "loom_note").map(matterAttachmentHandle);
  if (!refs.length) return;
  const numbered = refs.filter((a) => a.brief);
  if (
    numbered.length &&
    (numbered.length !== attachments.length ||
      new Set(numbered.map((i) => i.brief!.signal)).size !== numbered.length)
  )
    throw new Error(changed);
  for (const { id } of refs) {
    if (typeof id !== "string" || !id.startsWith("loom2:"))
      throw new Error("旧版脉络引用已停用，请重新选择资料");
  }
  let revision = destination?.scopeRevision;
  async function snapshot() {
    const state = await rt.loomCore.overview?.();
    if (
      (state && !state.options.enabled) ||
      (revision !== undefined && state?.options.revision !== revision)
    ) {
      throw new Error("脉络授权范围已变化，请重新选择资料");
    }
    revision = state?.options.revision;
    const instance = destination?.instance;
    if (instance && state?.options.chatInstances?.[instance.providerId] !== instance.instanceId) {
      throw new Error(targetChanged);
    }
    const documents = state ? chatContexts(state) : await rt.loomCore.documents();
    const rows = new Map<string, string>();
    const bases = new Map<string, string>();
    const positions = new Set<number>();
    const labels = new Map<string, string>();
    for (const ref of refs) {
      const { id, brief: pin } = ref;
      const matter = id.slice("loom2:".length);
      if (matter.startsWith("doc:")) {
        if (rows.has(id)) throw new Error(changed);
        const resolved = libraryReference(state, destination, ref, question, attachments.length === 1);
        rows.set(id, resolved.prompt);
        bases.set(id, resolved.basis);
        if (resolved.sensitive) labels.set(id, "可能含敏感信息");
        continue;
      }
      if (matter.startsWith("track:") || ref.library !== undefined) throw new Error(changed);
      if (!pin) {
        rows.set(id, formatMatterReference(matter, documents));
        continue;
      }
      const item = state?.brief?.items.find(
        (i) => i.id === pin.signal && i.matter === matter && i.revision === pin.revision
      );
      const doc = documents.find(
        (d) => d.id === matter && d.revision === pin.revision && d.status === "current"
      );
      const suggestion = doc?.proposals.find((p) => p.id === item?.proposal && p.state !== "changed");
      if (
        positions.has(pin.position) ||
        pin.scope !== state?.options.revision ||
        pin.scope !== state.brief?.scope ||
        !item ||
        !suggestion ||
        !doc
      )
        throw new Error(changed);
      positions.add(pin.position);
      // Include the selected advice without account IDs, raw evidence, delivery routes or other suggestions.
      const { title, kind, why, options, due } = suggestion;
      const text = JSON.stringify({
        title: doc.title,
        revision: doc.revision,
        body: doc.body,
        advice: { title, kind, why, options, due },
        sensitive: item.risk,
      });
      const selection = matterSelectionKey(ref);
      labels.set(selection, item.risk === false ? "简报审核" : "可能含敏感信息");
      const warning = item.risk ? "可能含敏感信息，请核对外发范围。" : "";
      rows.set(
        selection,
        "简报原第 " +
          pin.position +
          " 项。" +
          warning +
          "\n<veloom_matter>" +
          text.replace(/</g, "\\u003c") +
          "</veloom_matter>"
      );
    }
    await destination?.assertCurrent();
    return { rows, labels, bases };
  }

  const { rows: original, labels, bases } = await snapshot();
  async function assertCurrent() {
    const latest = await snapshot();
    for (const [id, text] of original) {
      if (latest.rows.get(id) !== text || latest.bases.get(id) !== bases.get(id)) throw new Error(changed);
    }
  }
  return {
    briefLabel: (id) => labels.get(id),
    prompt(id) {
      const text = original.get(id);
      if (!text) throw new Error(changed);
      return text;
    },
    assertCurrent,
    guard: (send) => async (url, init) => {
      await assertCurrent();
      destination?.session();
      init?.signal?.throwIfAborted();
      return send(url, { ...init, redirect: "error" });
    },
  };
}
