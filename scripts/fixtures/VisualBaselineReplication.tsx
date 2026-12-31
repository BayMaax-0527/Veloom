import { useMemo, useState } from "react";
import type {
  PromptAttachment,
  SessionGoalState,
  SkillInfo,
  UserQuestionRequest,
} from "../../packages/shared/src/Types.js";
import { renderAppComposer } from "../../packages/ui/src/app/AppComposerAndChat.js";
import type { AppState } from "../../packages/ui/src/app/UseAppState.js";
import { LoomiDialog } from "../../packages/ui/src/components/LoomiDialog.js";
import { createMockVeloomClient, VeloomClientProvider } from "../../packages/ui/src/services/VeloomClient.js";
import { noop, samplePrefs, sampleProject, sampleProvider, sampleSession } from "./VisualBaselineMockData.js";

const waiting = [
  '[data-goal-status="waiting_user"]',
  "[data-question-id] strong",
  "[data-question-id] textarea",
];
const resumed = '[data-goal-status="active"][data-goal-activation="armed"]';
const role = 'button[aria-pressed="true"][aria-label*="目标"]';
const selected = '[role="listbox"] [role="option"]';
export const replicationProbes = {
  chat_replicate: [".composer-box", role],
  chat_replay: [".composer-box", selected],
  chat_waiting: waiting,
  chat_resumed: [resumed, ".composer-box"],
  popup_replicate: ["#agent-input", role],
  popup_replay: ["#agent-input", selected],
  popup_waiting: waiting,
  popup_resumed: [resumed, "#agent-input"],
};
type Scene = keyof typeof replicationProbes;
const skill: SkillInfo = {
  name: "集团 经营月报",
  description: "按本期明细更新抵销和分部报表",
  scope: "global",
  path: "/demo/SKILL.md",
  kind: "replication",
  targetFormat: "xlsx",
  managedPersonalId: "monthly",
};
const names = ["华北一部.xlsx", "华东二部.xlsx", "集团月报.xlsx", "华南三部.xlsx"];
const files = names.map((name, index) => ({
  kind: "file" as const,
  id: String(index),
  path: sampleProject.path + "/" + name,
  name,
  size: 4520,
  replicationStructure: { linkedSheets: index === 2, reportObjects: false, multipleSheets: index === 2 },
}));
const start = "/replicate 提炼部门汇总、内部抵销和交付核对规则";

function sampleGoal(scene: Scene): SessionGoalState | null {
  if (!scene.endsWith("_waiting") && !scene.endsWith("_resumed")) return null;
  const sessionId = scene.startsWith("popup_") ? "loomi:replication:month" : sampleSession.id;
  const request: UserQuestionRequest = {
    id: "monthly",
    sessionId,
    header: "确认两项业务口径",
    mode: "blocking",
    createdAt: 1,
    question:
      "下列两种算法在本期得数相同，跨月后可能不同。\n\n1. **月份归属**：跨月业务按入账月还是业务月纳入？\n2. **内部抵销**：使用内部交易金额，还是按收入的 10% 计算？",
  };
  const pending = scene.endsWith("_waiting");
  return {
    id: "monthly",
    sessionId,
    objective: start,
    replication: { mode: "replicate" },
    ...(pending ? { question: request } : {}),
    status: pending ? "waiting_user" : "active",
    activation: pending ? "disarmed" : "armed",
    revision: 3,
    roundCount: pending ? 1 : 2,
    maxRounds: 30,
    consecutiveBlockedChecks: 0,
    updatedAt: 1,
    lastProgressSummary: pending
      ? "已核对三份明细和汇总表"
      : "已按入账月和内部交易金额重新核算，正在逐项对照汇总表",
  };
}

function MainInput({ scene }: { scene: Scene }) {
  const [input, setInput] = useState(scene === "chat_replicate" ? start : "");
  const [attachments, setAttachments] = useState<PromptAttachment[]>(scene === "chat_replicate" ? files : []);
  const goal = sampleGoal(scene);
  return renderAppComposer(
    {
      input,
      setInput,
      attachments,
      setAttachments,
      providers: [sampleProvider],
      currentProviderId: sampleProvider.id,
      activeSessionId: sampleSession.id,
      activeProjectId: sampleProject.id,
      activeProject: sampleProject,
      sessions: [sampleSession],
      activeSession: sampleSession,
      prefs: { preferences: samplePrefs },
      ext: { skills: [skill] },
      loom: { loomEnabled: false, loom2Snapshot: null },
      stream: { commandsBySession: {} },
      nav: {},
      actions: { handleSend: noop },
      chatMemory: { activeQueuedItems: [] },
      agentCollab: { goal },
      agentWorkflow: { workflow: { pendingQuestion: goal?.question }, queue: { nextStep: [], nextTurn: [] } },
      isStreaming: goal?.status === "active",
    } as unknown as AppState,
    false
  );
}

export function SceneReplication({ scene, theme }: { scene: Scene; theme: "light" | "dark" }) {
  const client = useMemo(() => {
    const goal = sampleGoal(scene);
    return createMockVeloomClient({
      loomiPopup: {
        context: async () => ({
          theme,
          domain: "work",
          project: sampleProject,
          enabled: true,
          models: [],
          appearance: undefined,
          enterKeyMode: "enter",
          skills: [skill],
        }),
        inspectReplication: async () => ({ attachments: files, warnings: [] }),
        getReplication: async () => ({
          sessionId: goal?.sessionId ?? "",
          goal,
          pendingQuestion: goal?.question ?? null,
        }),
      },
      quickInbox: { getDroppedFilePaths: () => files.map((file) => file.path) },
    });
  }, [scene, theme]);
  if (scene.startsWith("popup_"))
    return (
      <VeloomClientProvider client={client}>
        <LoomiDialog />
      </VeloomClientProvider>
    );
  return (
    <main
      className="vl-main-stage"
      style={{ display: "flex", flexDirection: "column", justifyContent: "flex-end", height: "100%" }}
    >
      <MainInput scene={scene} />
    </main>
  );
}

export async function enterVisualCommand(scene: string) {
  if (scene.endsWith("_waiting")) {
    const card = document.querySelector("[data-question-id]");
    const submit = [...(card?.querySelectorAll("button") ?? [])].at(-1);
    if (card?.textContent?.includes("**") || !submit)
      throw new Error("Missing formatted question in " + scene);
    assertVisible(submit, scene);
  }
  if (!scene.endsWith("_replay") && scene !== "popup_replicate") return;
  const input = document.querySelector<HTMLTextAreaElement>(
    scene.startsWith("popup_") ? "#agent-input" : ".composer-box textarea"
  );
  if (!input) throw new Error("Missing command input in " + scene);
  input.focus();
  const command = scene.endsWith("_replay") ? "/replay " : start;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, command);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  if (scene === "popup_replicate") {
    const transfer = new DataTransfer();
    for (const name of names) transfer.items.add(new File(["data"], name));
    input.dispatchEvent(new DragEvent("drop", { bubbles: true, dataTransfer: transfer }));
  }
  await new Promise((resolve) => setTimeout(resolve, 220));
  if (scene === "popup_replicate") {
    const toggle = document.querySelector(role);
    if (!toggle?.parentElement) throw new Error("Missing target role in " + scene);
    assertVisible(toggle, scene);
    const box = toggle.getBoundingClientRect();
    const chip = toggle.parentElement.getBoundingClientRect();
    if (box.top < chip.top || box.bottom > chip.bottom)
      throw new Error("Role control extends outside attachment in " + scene);
  }
  if (scene.endsWith("_replay")) assertVisible(document.querySelector('[role="option"]')!, scene);
}

function assertVisible(element: Element, scene: string) {
  const box = element.getBoundingClientRect();
  const at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  if (!at || (!element.contains(at) && !(element.matches(":disabled") && element.parentElement === at)))
    throw new Error("Control clipped or covered in " + scene + " " + at?.outerHTML.slice(0, 120));
}
