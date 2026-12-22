import { t as translate, type I18nKey } from "@veloom/shared/I18n.js";
import { createContext, useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";
import type { TaskAccess } from "@veloom/shared/TaskAccess.js";
import { useT } from "../app/UseLocale.js";
import { tryGetVeloomClient } from "../services/VeloomClient.js";

const choices: ReadonlyArray<readonly [TaskAccess["preset"], I18nKey, I18nKey]> = [
  ["ask", "cc.access.ask.label", "cc.access.ask.desc"],
  ["assist", "cc.access.assist.label", "cc.access.assist.desc"],
  ["full", "cc.access.full.label", "cc.access.full.desc"],
];
const restrictions: ReadonlyArray<
  readonly ["readOnly" | "noCommands" | "noExtensions" | "noDesktop", I18nKey]
> = [
  ["readOnly", "cc.access.readOnly"],
  ["noCommands", "cc.access.noCommands"],
  ["noExtensions", "cc.access.noExtensions"],
  ["noDesktop", "cc.access.noDesktop"],
];
export function useTaskAccess(
  session: string,
  providerId: string,
  modelId: string | null,
  project?: string | null,
  instance?: string,
  defaults?: { mode?: string; save: (mode: string | null) => Promise<unknown> },
  workspaceLabel?: string | null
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
  const resetAll = useCallback(() => {
    setValues({});
    setTemporary(undefined);
    setNative(undefined);
  }, []);
  useEffect(() => {
    const client = tryGetVeloomClient();
    const unsubs: Array<() => void> = [];
    const onChatEvent = client?.chat?.onEvent;
    if (typeof onChatEvent === "function") {
      unsubs.push(
        onChatEvent((event) => {
          if (event.type === "approvals_cleared" || event.type === "app_state_restored") {
            resetAll();
          }
        })
      );
    }
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [resetAll]);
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
    workspaceLabel: workspaceLabel ?? null,
    value,
    set,
    consume,
    resetAll,
    modeId: native?.key === key ? native.mode : undefined,
    setMode: (mode: string | undefined) => setNative(mode ? { key, mode } : undefined),
  };
}
export function useComposerAccess(
  { session, provider, model }: { session: string; provider: string; model: string | null },
  project: { id: string; path?: string; name?: string } | null,
  account: string | undefined,
  prefs: ReturnType<typeof import("../app/UseAppPreferences.js").useAppPreferences>
) {
  return useTaskAccess(
    session,
    provider,
    model,
    project?.id ?? null,
    account,
    {
      mode: prefs.preferences.defaultModesByProvider?.[provider],
      save: (mode) => prefs.handleUpdatePreferences({ defaultModesByProvider: { [provider]: mode } }),
    },
    project?.path ?? project?.name ?? null
  );
}
export type TaskMenu = ReturnType<typeof useTaskAccess>;
export const TaskMenuContext = createContext<TaskMenu | null>(null);
export function taskLabel({ value }: TaskMenu, en?: boolean) {
  const loc = en === undefined ? undefined : en ? "en-US" : "zh-CN";
  const selected = choices.find((c) => c[0] === value.preset)!;
  return (
    translate(selected[1], undefined, loc) +
    (restrictions.some(([id]) => value[id]) ? translate("cc.access.customSuffix", undefined, loc) : "")
  );
}
export function TaskAccessMenu({ menu, close }: { menu: TaskMenu; close: () => void }) {
  const { t } = useT();
  const [expanded, expand] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { value, set } = menu;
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
      {choices.map(([id, labelKey, descKey]) => {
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
                {isWarnConfirm ? t("cc.access.confirmFull") : t(labelKey)}
              </span>
              <span className="ec-engine-option-desc ec-access-description">
                {isWarnConfirm
                  ? t("cc.access.confirmFullScope", {
                      workspace: menu.workspaceLabel || t("nav.space"),
                    })
                  : t(descKey)}
              </span>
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
            <span className="ec-engine-option-name">{t("cc.access.adjustScope")}</span>
          </span>
          <span className="ec-engine-check">
            <ChevronDown size={14} className={`ec-engine-chevron-rot${expanded ? " is-open" : ""}`} />
          </span>
        </button>
        {expanded &&
          restrictions.map(([id, labelKey]) => (
            <button
              type="button"
              key={id}
              role="menuitemcheckbox"
              aria-checked={!!value[id]}
              className="ec-engine-option"
              onClick={() => set({ ...value, [id]: !value[id] })}
            >
              <span className="ec-engine-option-copy">
                <span className="ec-engine-option-name">{t(labelKey)}</span>
              </span>
              <span className="ec-engine-check">{value[id] ? <Check size={14} /> : null}</span>
            </button>
          ))}
      </div>
    </>
  );
}
