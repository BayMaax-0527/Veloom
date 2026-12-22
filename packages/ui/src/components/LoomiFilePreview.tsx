import { useEffect, useState, useCallback } from "react";
import type { LiteProductPreview, LiteRequest } from "@veloom/shared/LoomLite.js";
import type { SpreadsheetSearchLocation } from "@veloom/shared/Types.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useT } from "../app/UseLocale.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { OfficeDocPreview } from "./OfficeDocPreview.js";
import { SpreadsheetPreview } from "./SpreadsheetPreview.js";
import { MarkdownView } from "./MarkdownView.js";
import styles from "./RightAgentWorkInspector.module.css";
import common from "./ProactiveAgentView.module.css";

type Pin = Omit<Extract<LiteRequest, { op: "previewProduct" }>, "op" | "target">;
export function LoomiFilePreview({
  pin,
  agent,
  title,
  loomiName = "Loomi",
}: {
  pin: Pin;
  agent: AgentController;
  title: string;
  loomiName?: string;
}) {
  const { t } = useT();
  const { cardId, productId, revision } = pin;
  const { loom2 } = useVeloomClient();
  const [preview, setPreview] = useState<LiteProductPreview>();
  const [error, setError] = useState("");
  const load = useCallback(
    async (target?: SpreadsheetSearchLocation) => {
      const result = await loom2.core.lite({ op: "previewProduct", cardId, productId, revision, target });
      if (!result.preview) throw new Error(t("lc.preview.viewLocal"));
      return result.preview;
    },
    [loom2, cardId, productId, revision, t]
  );
  useEffect(() => {
    let active = true;
    setError("");
    setPreview(undefined);
    void load().then(
      (payload) => {
        if (active) setPreview(payload);
      },
      (reason) => {
        if (active) setError(formatIpcError(reason, t("lc.preview.loadFailed")));
      }
    );
    return () => {
      active = false;
    };
  }, [load, t]);
  function ask(prompt: string) {
    if (agent.pending) return;
    agent.setMode("chat");
    agent.edit(agent.chatKey, (old) => ({ text: [old.text, prompt].filter(Boolean).join("\n") }));
    requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
  }
  if (error) return <div className={common.warning}>{error}</div>;
  if (!preview) return <div className={common.meta}>{t("lc.preview.opening")}</div>;
  if (preview.kind === "mindmap") return <MarkdownView passive content={preview.text} />;
  if (preview.kind === "text")
    return title.toLowerCase().endsWith(".md") ? (
      <MarkdownView passive content={preview.text} />
    ) : (
      <pre className={styles.codeBlock}>{preview.text}</pre>
    );
  return (
    <div className={styles.filePreview}>
      {preview.kind === "sheet" ? (
        <SpreadsheetPreview
          compact
          relativePath={title}
          filePath={title}
          projectRoot=""
          data={preview.data}
          readWindow={async (target) => {
            const next = await load(target);
            if (next.kind !== "sheet") throw Error(t("lc.preview.typeChanged"));
            return next.data;
          }}
          askLabel={t("lc.preview.askLoomi", { loomiName })}
          onAskAiForRange={ask}
          onRangeSelected={() => {}}
        />
      ) : preview.kind === "office" ? (
        <OfficeDocPreview
          compact
          relativePath={title}
          data={preview.data}
          onAnchorChange={() => {}}
          onAskAi={ask}
        />
      ) : null}
    </div>
  );
}
