import { getVeloDisplayName } from "@veloom/shared";
import type { LiteDomain, LiteRequest } from "@veloom/shared/LoomLite";
import type { VeloomApi } from "@veloom/shared/Types";
import { ArrowUpRight, Pin, PinOff, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useVeloDrafts } from "../app/UseVeloDrafts.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { FloatingToastViewport } from "./FloatingToast.js";
import { MarkdownView } from "./MarkdownView.js";
import common from "./ProactiveAgentView.module.css";
import { VeloAvatar } from "./VeloAvatar.js";
import { attachFiles, VeloComposer } from "./VeloComposer.js";
import styles from "./VeloDialog.module.css";
import { VeloThinkingBubble } from "./VeloThinkingBubble.js";

type Popup = VeloomApi["veloPopup"];
type PopupReply = Awaited<ReturnType<Popup["chat"]>>;

/** This surface has no journal or delivery bridge. Only the most recent answer is displayed. */
export function VeloDialog() {
  const { veloPopup, quickInbox } = useVeloomClient();
  const [context, setContext] = useState<Awaited<ReturnType<Popup["context"]>>>();
  const [reply, setReply] = useState<PopupReply>();
  const [question, setQuestion] = useState("");
  const [error, setError] = useState("");
  const [pinned, setPinned] = useState(false);
  const [pending, setPending] = useState<"chat" | "create">();
  const drafts = useVeloDrafts(context?.project?.id);
  const visible = useRef(true);
  const pinnedRef = useRef(false);
  const speechActiveRef = useRef(false);
  const pickingFilesRef = useRef(false);
  const cancelSpeechRef = useRef<(() => void) | null>(null);
  const loadSeqRef = useRef(0);
  const visit = useRef(0);
  const todoRequest = useRef<{ key: string; id: string } | null>(null);
  const answer = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    async function load() {
      const seq = ++loadSeqRef.current;
      visible.current = true;
      try {
        const ctx = await veloPopup.context();
        if (!active || seq !== loadSeqRef.current) return;
        document.documentElement.dataset.theme = ctx.theme;
        if (typeof ctx.contentFontSize === "number") {
          document.documentElement.style.setProperty(
            "--vl-content-font-size",
            `calc(${ctx.contentFontSize}px * var(--vl-font-scale, 1))`
          );
        }
        if (typeof ctx.codeFontSize === "number") {
          document.documentElement.style.setProperty(
            "--vl-code-font-size",
            `calc(${ctx.codeFontSize}px * var(--vl-font-scale, 1))`
          );
        }
        setContext(ctx);
        const nextPinned = Boolean(ctx.pinned);
        pinnedRef.current = nextPinned;
        setPinned(nextPinned);
        requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
      } catch (e) {
        if (!active || seq !== loadSeqRef.current) return;
        setError(formatIpcError(e, "无法读取 Loomi 设置"));
      }
    }
    function clear() {
      visible.current = false;
      visit.current++;
      setPending(undefined);
      setQuestion("");
      setReply(undefined);
      setError("");
    }
    function onBlur() {
      if (!pinnedRef.current && !pickingFilesRef.current && !speechActiveRef.current) clear();
    }
    function onEscape(event: KeyboardEvent) {
      if (
        event.key === "Escape" &&
        !event.isComposing &&
        !speechActiveRef.current &&
        !document.querySelector('[role="menu"]')
      ) {
        cancelSpeechRef.current?.();
        if (!pinnedRef.current) clear();
        void veloPopup.hide();
      }
    }
    function visibility() {
      if (document.hidden) {
        cancelSpeechRef.current?.();
        if (!pinnedRef.current) clear();
      }
    }
    void load();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("keydown", onEscape);
    window.addEventListener("focus", load);
    window.addEventListener("blur", onBlur);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("keydown", onEscape);
      window.removeEventListener("focus", load);
      window.removeEventListener("blur", onBlur);
    };
  }, [veloPopup]);

  async function togglePin() {
    const next = !pinnedRef.current;
    pinnedRef.current = next;
    setPinned(next);
    try {
      const res = await veloPopup.setPinned(next);
      pinnedRef.current = res.pinned;
      setPinned(res.pinned);
    } catch {
      // ignore if detached mock lacks setPinned implementation
    }
  }

  async function open(target: Parameters<Popup["open"]>[0]) {
    cancelSpeechRef.current?.();
    const origin = visit.current;
    setError("");
    try {
      await veloPopup.open(target);
    } catch (error) {
      if (visible.current && visit.current === origin) {
        setError("主窗口未打开，请重试。" + formatIpcError(error, ""));
      }
    }
  }
  const agent = {
    ...drafts,
    pending,
    setError,
    create: async (title: string, domain: LiteDomain, paths: string[]) => {
      if (pending) return false;
      const origin = visit.current;
      const key = JSON.stringify([title, domain, paths]);
      if (todoRequest.current?.key !== key) {
        todoRequest.current = { key, id: crypto.randomUUID() };
      }
      setPending("create");
      setError("");
      try {
        const created = await veloPopup.createTodo({
          requestId: todoRequest.current.id,
          title,
          domain,
          paths: paths.length ? paths : undefined,
        });
        todoRequest.current = null;
        if (visible.current && visit.current === origin) {
          setQuestion("");
          setReply({
            text: `已记入待跟进事项：**${created.title}**`,
            target: created.workId
              ? {
                  workId: created.workId,
                  label: "在主窗口查看这项待办",
                }
              : undefined,
          });
        }
        return true;
      } catch (e) {
        if (visible.current && visit.current === origin) setError(formatIpcError(e, "新建待办未完成"));
        return false;
      } finally {
        if (visit.current === origin) setPending(undefined);
      }
    },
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
        if (visit.current === origin) setPending(undefined);
      }
    },
  };

  const veloName = getVeloDisplayName(context?.appearance);
  return (
    <div
      className={styles.shell}
      data-palette={context?.appearance?.palette ?? "sky"}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        if (!pending)
          attachFiles(
            agent,
            quickInbox.getDroppedFilePaths(Array.from(e.dataTransfer.files)),
            !!context?.enabled,
            context?.domain ?? "work"
          );
      }}
    >
      <div className={styles.dialog} role="dialog" aria-label={`${veloName} 对话小窗`}>
        <header>
          <VeloAvatar
            appearance={context?.appearance}
            size={28}
            state={pending ? "thinking" : "idle"}
            animated={!!pending}
          />
          <b className={styles.brand}>{veloName}</b>
          {context && !context.enabled && (
            <>
              <small>未启用</small>
              <button type="button" className={styles.jump} onClick={() => void open({ openScope: true })}>
                前往启用
                <ArrowUpRight size={12} />
              </button>
            </>
          )}
          <div className={styles.headActions}>
            <button
              type="button"
              className="vl-icon-button"
              aria-label={pinned ? "取消钉住小窗" : "钉住小窗"}
              aria-pressed={pinned}
              title={pinned ? "取消钉住（切去其他窗口后自动收起）" : "钉住小窗（跨窗口复制粘贴时不收起）"}
              onClick={() => void togglePin()}
            >
              {pinned ? <PinOff size={14} /> : <Pin size={14} />}
            </button>
            <button
              type="button"
              className="vl-icon-button"
              aria-label="收起小窗"
              onClick={() => {
                cancelSpeechRef.current?.();
                void veloPopup.hide();
              }}
            >
              <X size={15} />
            </button>
          </div>
        </header>
        {(reply || pending || error) && (
          <div ref={answer} className={styles.reply} role="status">
            {question && <div className={styles.question}>{question}</div>}
            {pending &&
              (pending === "create" ? (
                "正在保存待办…"
              ) : (
                <VeloThinkingBubble appearance={context?.appearance} />
              ))}
            {reply?.risk && <span className={common.warning}>可能含敏感信息。{reply.risk}</span>}
            {reply && <MarkdownView passive content={reply.text} />}
            {reply?.target && (
              <div className={styles.jumpRow}>
                <button
                  type="button"
                  className={styles.jump}
                  onClick={() => {
                    if (!reply.target) return;
                    const { workId, cardId, productId } = reply.target;
                    void open({
                      ...(workId && { workId }),
                      ...(cardId && { cardId }),
                      ...(productId && { productId }),
                    });
                  }}
                >
                  <span>{reply.target.label}</span>
                  <ArrowUpRight size={13} />
                </button>
              </div>
            )}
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
            readsRecords={context.readsRecords}
            onScope={() => void open({ openScope: true })}
            unavailable={context.unavailable}
            defaultDomain={context.domain}
            enterKeyMode={context.enterKeyMode}
            project={context.project}
            veloAppearance={context.appearance}
            cancelSpeechRef={cancelSpeechRef}
            onSpeechActiveChange={(active) => {
              speechActiveRef.current = active;
            }}
            onPickingFilesChange={(picking) => {
              pickingFilesRef.current = picking;
            }}
          />
        )}
        <FloatingToastViewport scope="app" />
      </div>
    </div>
  );
}
