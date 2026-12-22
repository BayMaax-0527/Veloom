import { createContext, useEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import { useLocale } from "../app/UseLocale.js";

const choices = [
  [
    "ask",
    "请求批准",
    "修改原件、外部操作、搜索前先询问。",
    "Ask for approval",
    "Review original edits, external actions and search queries.",
  ],
  [
    "assist",
    "帮我批准",
    "自动批准本轮明确给出的低风险公开查询。",
    "Auto-review",
    "Allow low-risk public queries from your message.",
  ],
  [
    "full",
    "完全访问权限",
    "本任务可在当前项目新建成果、检索公开资料。修改原件、执行命令、外发仍须确认。",
    "Full access",
    "This task only. Create documents and run public searches. Originals, commands and external actions still need approval.",
  ],
] as const;
const restrictions = [
  ["readOnly", "只读", "Read only"],
  ["noCommands", "禁止命令", "Block commands"],
  ["noExtensions", "禁止外部扩展", "Block extensions"],
  ["noDesktop", "禁止桌面控制", "Block computer use"],
] as const;
export function useTaskAccess(
  session: string,
  providerId: string,
  modelId: string | null,
  project?: string | null,
  instance?: string,
  defaults?: { mode?: string; save: (mode: string | null) => Promise<unknown> }
) {
  const keyFor = (id: string) => JSON.stringify([project, id, providerId, modelId, instance]);
  const key = keyFor(session);
  const [values, setValues] = useState<Record<string, TaskAccess>>({});
  const [temporary, setTemporary] = useState<{ key: string; value: TaskAccess }>();
  const [native, setNative] = useState<{ key: string; mode: string }>();
  const value: TaskAccess = (temporary?.key === key ? temporary.value : values[key]) ?? {
    providerId,
    modelId,
    preset: "ask",
  };
  useEffect(() => {
    setTemporary((old) => (old?.key === key ? old : undefined));
    setNative((old) => (old?.key === key ? old : undefined));
  }, [key]);
  function set(choice: TaskAccess) {
    if (choice.preset === "full") {
      setTemporary({ key, value: choice });
      return;
    }
    setTemporary(undefined);
    setValues((before) => ({ ...before, [key]: choice }));
  }
  function consume(id?: string) {
    setTemporary((old) => (old?.key === key ? undefined : old));
    if (id && session !== id && value.preset !== "full")
      setValues((before) => {
        const next = { ...before, [keyFor(id)]: value };
        delete next[key];
        return next;
      });
  }
  return {
    defaults,
    value,
    set,
    consume,
    modeId: native?.key === key ? native.mode : undefined,
    setMode: (mode: string) => setNative({ key, mode }),
  };
}
export function useComposerAccess(
  { session, provider, model }: { session: string; provider: string; model: string | null },
  project: string | null,
  account: string | undefined,
  prefs: ReturnType<typeof import("../app/UseAppPreferences.js").useAppPreferences>
) {
  return useTaskAccess(session, provider, model, project, account, {
    mode: prefs.preferences.defaultModesByProvider?.[provider],
    save: (mode) => prefs.handleUpdatePreferences({ defaultModesByProvider: { [provider]: mode } }),
  });
}
export type TaskMenu = ReturnType<typeof useTaskAccess>;
export const TaskMenuContext = createContext<TaskMenu | null>(null);
export function taskLabel({ value }: TaskMenu, en = false) {
  const selected = choices.find((c) => c[0] === value.preset)!;
  return (
    selected[en ? 3 : 1] + (restrictions.some(([id]) => value[id]) ? (en ? " · Custom" : " · 已调整") : "")
  );
}
export function TaskAccessMenu({ menu, close }: { menu: TaskMenu; close: () => void }) {
  const [expanded, expand] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { value, set } = menu;
  const en = useLocale().startsWith("en");
  const key = value.providerId + "|" + value.modelId;
  const previous = useRef(key);
  useEffect(() => {
    if (previous.current !== key) {
      previous.current = key;
      setConfirm(false);
      expand(false);
    }
  }, [key]);
  return (
    <>
      {choices.map(([id, label, description, english, detail]) => {
        const isWarnConfirm = confirm && id === "full";
        return (
          <button
            type="button"
            key={id}
            className={`ec-engine-option is-multiline${isWarnConfirm ? " is-warning-confirm" : ""}`}
            role="menuitemradio"
            aria-checked={value.preset === id}
            onClick={() => {
              if (id === "full" && !confirm) {
                setConfirm(true);
                return;
              }
              set({ providerId: value.providerId, modelId: value.modelId, preset: id });
              setConfirm(false);
              close();
            }}
          >
            <span className="ec-engine-option-copy">
              <span className="ec-engine-option-name">
                {isWarnConfirm ? (en ? "Confirm for this task" : "确认仅本任务使用") : en ? english : label}
              </span>
              <span className="ec-engine-option-desc ec-access-description">{en ? detail : description}</span>
            </span>
            <span className="ec-engine-check">{value.preset === id ? <Check size={14} /> : null}</span>
          </button>
        );
      })}
      <div className="ec-engine-footer">
        <button
          type="button"
          role="menuitem"
          className="ec-engine-option"
          aria-expanded={expanded}
          onClick={() => {
            expand(!expanded);
            setConfirm(false);
          }}
        >
          <span className="ec-engine-option-copy">
            <span className="ec-engine-option-name">{en ? "Adjust scope" : "调整范围"}</span>
          </span>
          <span className="ec-engine-check">
            <ChevronDown size={14} className={`ec-engine-chevron-rot${expanded ? " is-open" : ""}`} />
          </span>
        </button>
        {expanded &&
          restrictions.map(([id, label, english]) => (
            <button
              type="button"
              key={id}
              role="menuitemcheckbox"
              aria-checked={!!value[id]}
              className="ec-engine-option"
              onClick={() => set({ ...value, [id]: !value[id] })}
            >
              <span className="ec-engine-option-copy">
                <span className="ec-engine-option-name">{en ? english : label}</span>
              </span>
              <span className="ec-engine-check">{value[id] ? <Check size={14} /> : null}</span>
            </button>
          ))}
      </div>
    </>
  );
}
