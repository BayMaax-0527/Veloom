import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { VeloomApi } from "@veloom/shared/Types";
import type { LiteRequest } from "@veloom/shared/LoomLite";
import { useVeloDrafts } from "../app/UseProactiveAgent.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { VeloAvatar } from "./VeloAvatar.js";
import { VeloComposer, attachFiles } from "./VeloComposer.js";
import { MarkdownView } from "./MarkdownView.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import styles from "./VeloDialog.module.css";
import common from "./ProactiveAgentView.module.css";

type Popup = VeloomApi["veloPopup"];
/** This surface has no journal or delivery bridge. Only the most recent answer is displayed. */
export function VeloDialog() {
  const { veloPopup, quickInbox } = useVeloomClient();
  const [context, setContext] = useState<Awaited<ReturnType<Popup["context"]>>>();
  const [reply, setReply] = useState<Awaited<ReturnType<Popup["chat"]>>>();
  const [question, setQuestion] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState<"chat">();
  const drafts = useVeloDrafts();
  const visible = useRef(true);
  const visit = useRef(0);
  const answer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    async function load() {
      visible.current = true;
      try {
        const ctx = await veloPopup.context();
        if (!active) return;
        document.documentElement.dataset.theme = ctx.theme;
        setContext(ctx);
        requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
      } catch (e) {
        setError(formatIpcError(e, "无法读取 Velo 设置"));
      }
    }
    function clear() {
      visible.current = false;
      visit.current++;
      setQuestion("");
      setReply(undefined);
      setError("");
    }
    function onEscape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.isComposing && !document.querySelector('[role="menu"]')) {
        clear();
        void veloPopup.hide();
      }
    }
    function visibility() {
      if (document.hidden) clear();
    }
    void load();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("keydown", onEscape);
    window.addEventListener("focus", load);
    window.addEventListener("blur", clear);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("keydown", onEscape);
      window.removeEventListener("focus", load);
      window.removeEventListener("blur", clear);
    };
  }, [veloPopup]);
  const agent = {
    ...drafts,
    pending,
    setError,
    run: async (request: LiteRequest) => {
      if (request.op !== "chat" || pending) return false;
      const origin = visit.current;
      setQuestion(request.text);
      setPending("chat");
      setReply(undefined);
      try {
        const result = await veloPopup.chat(request.text, request.domain ?? "work");
        if (visible.current && visit.current === origin) {
          setReply(result);
          requestAnimationFrame(() => answer.current?.scrollTo({ top: 0 }));
        }
        return true;
      } catch (e) {
        if (visible.current && visit.current === origin) setError(formatIpcError(e, "对话未完成"));
        return false;
      } finally {
        setPending(undefined);
      }
    },
  };
  return (
    <div
      className={styles.shell}
      data-palette={context?.appearance?.palette ?? "sky"}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (!pending) attachFiles(agent, quickInbox.getDroppedFilePaths(Array.from(e.dataTransfer.files)));
      }}
    >
      <div className={styles.dialog} role="dialog" aria-label="Velo 对话小窗">
        <header>
          <VeloAvatar
            appearance={context?.appearance}
            size={44}
            state={pending ? "thinking" : "idle"}
            animated={!!pending}
          />
          <b>Velo</b>
          {context && !context.enabled && <small>未启用，可以先记一条</small>}
          <button
            type="button"
            className="vl-icon-button"
            aria-label="收起小窗"
            onClick={() => void veloPopup.hide()}
          >
            <X size={15} />
          </button>
        </header>
        {(reply || pending || error) && (
          <div ref={answer} className={styles.reply} role="status">
            {question && <div className={styles.question}>{question}</div>}
            {pending && "正在整理…"}
            {reply?.risk && <span className={common.warning}>可能含敏感信息。{reply.risk}</span>}
            {reply && <MarkdownView passive content={reply.text} />}
            {error && (
              <div className={common.warning} role="alert">
                {error}
              </div>
            )}
          </div>
        )}
        {context && (
          <VeloComposer
            agent={agent}
            enabled={context.enabled}
            defaultDomain={context.domain}
            enterKeyMode={context.enterKeyMode}
            project={context.project}
          />
        )}
        <FloatingToastViewport scope="app" />
      </div>
    </div>
  );
}
