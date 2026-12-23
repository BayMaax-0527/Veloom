import { t as translate, type I18nKey } from "@veloom/shared/I18n.js";
import { createContext, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
  // Keep one choice per conversation in this renderer. A different model or
  // account must never recover an earlier elevation by switching back.
  const owner = JSON.stringify([project, session]);
  const route = JSON.stringify([providerId, modelId, instance]);
  const key = JSON.stringify([owner, route]);
  type Selection = { project?: string | null; route: string; value: TaskAccess };
  const [values, setValues] = useState<Record<string, Selection>>({});
  const [native, setNative] = useState<{ key: string; mode: string }>();
  const selected = values[owner]?.route === route ? values[owner] : undefined;
  const value: TaskAccess = selected?.value ?? { providerId, modelId, preset: "ask" };
  const revision = useRef(0);
  const version = revision.current;
  const resetAll = useCallback(() => {
    revision.current++;
    setValues({});
    setNative(undefined);
  }, []);
  useEffect(() => {
    const client = tryGetVeloomClient();
    const unsubs: Array<() => void> = [];
    const onChatEvent = client?.chat?.onEvent ?? client?.loomiPopup?.onEvent;
    if (typeof onChatEvent === "function") {
      unsubs.push(
        onChatEvent((event) => {
          if (event.type === "approvals_cleared" && event.providerId) {
            revision.current++;
            setValues((old) =>
              Object.fromEntries(
                Object.entries(old).filter(([, entry]) => entry.value.providerId !== event.providerId)
              )
            );
          } else if (event.type === "approvals_cleared" || event.type === "app_state_restored") {
            resetAll();
          }
        })
      );
    }
    return () => {
      for (const unsub of unsubs) unsub();
    };
  }, [resetAll]);
  useLayoutEffect(() => {
    setValues((old) => {
      let next = old;
      for (const [id, entry] of Object.entries(old)) {
        if (
          (id === owner && entry.route !== route) ||
          (entry.project !== project && entry.value.preset === "full") ||
          (id !== owner && id === JSON.stringify([project, "draft"]))
        ) {
          if (next === old) next = { ...old };
          delete next[id];
        }
      }
      return next;
    });
    setNative((old) => (old?.key === key ? old : undefined));
  }, [key, owner, project, route]);
  function set(choice: TaskAccess) {
    revision.current++;
    setValues((before) => ({ ...before, [owner]: { project, route, value: choice } }));
  }
  // Bind the draft before activating the created chat, including the first
  // send that creates a default project. Never transfer to a brief or retry.
  function bindDraft(id: string, projectId: string) {
    if (session !== "draft" || !selected || (project && project !== projectId)) return;
    setValues((before) => {
      if (before[owner] !== selected) return before;
      const next = { ...before, [JSON.stringify([projectId, id])]: { ...selected, project: projectId } };
      delete next[owner];
      return next;
    });
  }
  return {
    defaults,
    workspaceLabel: workspaceLabel ?? null,
    value,
    set,
    key,
    bindDraft,
    choiceFor: (projectId: string, id: string) => values[JSON.stringify([projectId, id])]?.value,
    unchanged: () => version === revision.current,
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
  const key = menu.key;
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
              if (id === "full" && value.preset !== id && !confirm) {
                setConfirm(true);
                return;
              }
              set({ ...value, preset: id });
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
