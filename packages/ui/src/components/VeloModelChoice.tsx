import type { LiteView } from "@veloom/shared/LoomLite";
import { Cpu } from "lucide-react";
import { useEffect, useState } from "react";
import { FileMenuButton } from "./FileActionMenu.js";
import styles from "./VeloComposer.module.css";

type Model = NonNullable<LiteView["models"]>[number];
type Choice = Pick<Model, "providerId" | "modelId">;
const storageKey = "veloom.velo.chatModel";

function savedChoice(): Choice | undefined {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) || "null");
    if (typeof value?.providerId === "string" && (!value.modelId || typeof value.modelId === "string"))
      return { providerId: value.providerId, modelId: value.modelId || undefined };
  } catch {
    // A temporary choice remains available without storage.
  }
  return undefined;
}

export function useVeloModel(
  models: LiteView["models"],
  busy: boolean,
  onError: (message: string) => void,
  veloName = "Loomi"
) {
  const [saved, setSaved] = useState(savedChoice);
  const [once, setOnce] = useState<Choice | null>();
  const choice = once === undefined ? saved : once;
  const matches = (model: Model) =>
    model.providerId === choice?.providerId && model.modelId === choice.modelId;
  const current = models?.find(matches);
  const missing = Boolean(choice && models && !current);
  useEffect(() => {
    function sync(event: StorageEvent) {
      if (!event.key || event.key === storageKey) setSaved(savedChoice());
    }
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  function pin(next?: Choice) {
    try {
      if (next) localStorage.setItem(storageKey, JSON.stringify(next));
      else localStorage.removeItem(storageKey);
      setSaved(next);
      setOnce(undefined);
    } catch {
      onError("未能保存前台模型，本轮选择仍有效。");
    }
  }
  const label = current?.label || (choice ? "所选模型不可用" : "跟随常规对话默认模型");
  const hint = (once !== undefined ? "仅本轮 · " : saved ? "已固定 · " : "") + label;
  const menu =
    models?.length || choice || saved ? (
      <FileMenuButton
        className={styles.mode}
        label={"选择前台模型，" + hint}
        title={hint}
        items={[
          {
            label: "跟随常规对话默认模型",
            checked: !choice,
            disabled: busy,
            run: () => setOnce(saved ? null : undefined),
          },
          ...(models ?? []).map((model) => ({
            label: model.label,
            checked: matches(model),
            disabled: busy,
            run: () => setOnce({ providerId: model.providerId, modelId: model.modelId }),
          })),
          ...(current && once
            ? [null, { label: `设为 ${veloName} 默认模型`, disabled: busy, run: () => pin(once) }]
            : []),
          ...(saved ? [{ label: "取消固定，恢复常规对话默认模型", disabled: busy, run: () => pin() }] : []),
        ]}
      >
        <Cpu size={16} />
      </FileMenuButton>
    ) : null;
  return { menu, choice, hint: choice || saved ? hint : undefined, missing, reset: () => setOnce(undefined) };
}
