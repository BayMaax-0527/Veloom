import {
  ArrowUp,
  Check,
  ChevronDown,
  FileText,
  MessageSquareText,
  NotebookPen,
  Paperclip,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import type { AgentController, useVeloDrafts } from "../app/UseProactiveAgent.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { computeNextQuickBarExpanded } from "./ComposerHelpers.js";
import { FileMenuButton } from "./FileActionMenu.js";
import { pushFloatingToast } from "./FloatingToast.js";
import type { VeloProps } from "./ProactiveAgentView.js";
import { SpeechInlineOverlays, SpeechMicButton, SpeechVoiceCapsule } from "./SpeechVoiceBar.js";
import { useSpeechRecorder } from "./UseSpeechRecorder.js";
import styles from "./VeloComposer.module.css";

type Drafts = ReturnType<typeof useVeloDrafts> & Pick<AgentController, "setError" | "pending">;
type Conversation = Drafts &
  Partial<Pick<AgentController, "card" | "brief" | "work" | "view" | "setBrief" | "create" | "setFilter">> &
  Pick<AgentController, "run">;
type ComposerProps = Pick<VeloProps, "enterKeyMode" | "defaultDomain" | "project"> & {
  agent: Conversation;
  enabled: boolean;
  readsRecords?: boolean;
  unavailable?: boolean;
  onSpeechActiveChange?: (active: boolean) => void;
  cancelSpeechRef?: MutableRefObject<(() => void) | null>;
  onPickingFilesChange?: (picking: boolean) => void;
};

export function attachFiles(agent: Drafts, paths: string[], enabled = true) {
  if (!paths.length) return;
  const effectiveMode = agent.mode === "chat" && !enabled ? "record" : agent.mode;
  const todo = effectiveMode === "todo";
  const chat = effectiveMode === "chat";
  const limit = todo ? 40 : 8;
  const limitMsg = todo
    ? "一条待办最多关联 40 个文件。"
    : chat
      ? "单次对话最多关联 8 个文件。"
      : "一条记录最多附带 8 个文件。";
  const merge = (prev: string[]) => {
    const next = [...new Set([...prev, ...paths])];
    if (next.length > limit) {
      agent.setError(limitMsg);
      return prev;
    }
    return next;
  };
  if (todo) agent.setPaths(merge);
  else if (chat) agent.setChatFiles(merge);
  else {
    agent.setRecordFiles(merge);
    agent.openRecord();
  }
}

export function VeloComposer({
  agent,
  enabled,
  readsRecords,
  unavailable,
  defaultDomain,
  enterKeyMode,
  project,
  onSpeechActiveChange,
  cancelSpeechRef,
  onPickingFilesChange,
}: ComposerProps) {
  const { brief, card, work, mode, images, copies } = agent;
  const { quickInbox } = useVeloomClient();
  const area = useRef<HTMLTextAreaElement>(null);
  const [saving, setSaving] = useState(false);
  const [reading, setReading] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const locked = useRef(false);
  const collapsedWidthRef = useRef<number>(0);
  const measureCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const current = mode === "chat" && !enabled ? "record" : mode;
  const chat = current === "chat",
    todo = current === "todo",
    record = current === "record";
  const input = chat ? agent.input : todo ? agent.todo : agent.note;
  const setInput = chat ? agent.setInput : todo ? agent.setTodo : agent.setNote;
  const paths = todo ? agent.paths : chat ? agent.chatFiles : agent.recordFiles;
  const removePath = (target: string) => {
    const setter = todo
      ? agent.setPaths
      : chat
        ? agent.setChatFiles
        : agent.recordFiles && agent.setRecordFiles;
    setter((old) => old.filter((p) => p !== target));
    agent.setCopies((old) => ({ ...old, [target]: "" }));
  };
  const focused = chat && (brief || card || work);
  const domain =
    (focused &&
      (card?.domain || work?.domain || agent.view?.turns.find((t) => t.id === brief?.id)?.domain)) ||
    agent.domains[current] ||
    defaultDomain;
  const setDomain = (value: typeof domain) => agent.setDomains((old) => ({ ...old, [current]: value }));
  const pending = saving || !!agent.pending;
  const speech = useSpeechRecorder({
    value: input,
    onChange: setInput,
    textareaRef: area,
    disabled: pending,
    onNotice: (message) => pushFloatingToast(message),
  });
  useEffect(() => {
    onSpeechActiveChange?.(speech.active);
  }, [speech.active, onSpeechActiveChange]);
  useEffect(() => {
    if (!cancelSpeechRef) return;
    cancelSpeechRef.current = () => {
      if (speech.active) void speech.cancel();
    };
    return () => {
      cancelSpeechRef.current = null;
    };
  }, [cancelSpeechRef, speech]);
  const busy = pending || speech.active || reading > 0;
  const blocked = busy || !(input.trim() || paths.length || (record && images.length));
  const hasLeading = enabled || (!chat && Boolean(agent.create));
  const lastSignal = useRef(0);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    if (agent.recordSignal !== lastSignal.current) {
      lastSignal.current = agent.recordSignal;
      el.focus();
    }
    const cs = window.getComputedStyle(el);
    const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const lineH = parseFloat(cs.lineHeight) || 20;
    const singleLineHeight = Math.max(32, Math.round(lineH + padY));
    if (!expanded) {
      const usable = Math.max(0, el.clientWidth - padX);
      if (usable > 40) collapsedWidthRef.current = usable;
    }

    el.style.height = "auto";
    const scrollH = el.scrollHeight;

    let measuredTextWidth: number | null = null;
    if (expanded && input && !input.includes("\n")) {
      if (!measureCanvasRef.current) {
        measureCanvasRef.current = document.createElement("canvas");
      }
      const ctx = measureCanvasRef.current.getContext("2d");
      if (ctx) {
        ctx.font = cs.font || `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
        measuredTextWidth = ctx.measureText(input).width;
      }
    }

    const fallbackCollapsedWidth = Math.max(0, el.clientWidth - 220);
    const effectiveCollapsedWidth = expanded
      ? collapsedWidthRef.current > 0
        ? Math.min(collapsedWidthRef.current, Math.max(100, fallbackCollapsedWidth))
        : fallbackCollapsedWidth
      : collapsedWidthRef.current;

    const nextExpanded = computeNextQuickBarExpanded({
      currentlyExpanded: expanded,
      value: input,
      scrollHeight: scrollH,
      singleLineHeightThreshold: singleLineHeight + 6,
      measuredTextWidth,
      collapsedInnerWidth: effectiveCollapsedWidth,
    });

    if (nextExpanded !== expanded) {
      setExpanded(nextExpanded);
      return;
    }

    if (input) {
      el.style.height = `${Math.min(160, Math.max(singleLineHeight, scrollH))}px`;
    } else {
      el.style.height = "";
    }
  }, [input, current, hasLeading, expanded, agent.recordSignal]);
  function change(next: typeof mode) {
    if (busy) return;
    if (chat && agent.chatFiles.length > 0 && next !== "chat") {
      if (next === "todo") {
        agent.setPaths((prev) => [...new Set([...prev, ...agent.chatFiles])].slice(0, 40));
        if (!agent.todo.trim() && agent.input.trim()) agent.setTodo(agent.input);
      } else {
        agent.setRecordFiles((prev) => [...new Set([...prev, ...agent.chatFiles])].slice(0, 8));
        if (!agent.note.trim() && agent.input.trim()) agent.setNote(agent.input);
      }
      agent.setChatFiles([]);
    }
    agent.setMode(next);
    area.current?.focus();
  }
  function paste(event: React.ClipboardEvent) {
    if (busy || todo) return;
    const files = Array.from(event.clipboardData.items)
      .filter((item) => item.type.startsWith("image/"))
      .map((item) => item.getAsFile())
      .filter((f): f is File => !!f);
    if (!files.length) return;
    event.preventDefault();
    if (files.length + images.length > 6 || files.some((f) => f.size > 15 * 1024 * 1024)) {
      agent.setError("每条记录最多 6 张图片，每张不超过 15 MB。");
      return;
    }
    agent.openRecord();
    for (const file of files) {
      const reader = new FileReader();
      setReading((n) => n + 1);
      reader.onloadend = () => {
        setReading((n) => n - 1);
        const dataBase64 = typeof reader.result === "string" ? reader.result.split(",")[1] : undefined;
        if (!dataBase64) return agent.setError("无法读取图片，请重新粘贴。");
        agent.setImages((prev) => [
          ...prev,
          { id: crypto.randomUUID(), fileName: file.name || "截图.png", mimeType: file.type, dataBase64 },
        ]);
      };
      reader.readAsDataURL(file);
    }
  }
  async function send() {
    if (blocked || locked.current) return;
    locked.current = true;
    setSaving(true);
    try {
      agent.setError("");
      if (record) {
        const result = await quickInbox.submit({
          projectId: project?.id,
          domainScope: domain,
          text: input.trim(),
          images: images.map(({ fileName, mimeType, dataBase64 }) => ({ fileName, mimeType, dataBase64 })),
          files: paths.map((path) => ({ path, copyToProject: !!project && copies[path] === project.id })),
        });
        if (!result.ok) throw Error(result.error || "记录未保存");
        agent.setImages((all) => all.filter((i) => !images.includes(i)));
        agent.setCopies({});
        agent.setRecordFiles((files) => files.filter((p) => !paths.includes(p)));
        pushFloatingToast(readsRecords && enabled ? "已记在本机，Velo 会按授权范围整理" : "已记在本机", {
          tone: "success",
        });
      } else if (todo) {
        if (input.trim().length > 500) return agent.setError("一条待办最多 500 字。");
        const title =
          input.trim() ||
          (paths.length === 1
            ? "处理文件 " + paths[0].split(/[\\/]/).at(-1)
            : "处理 " + paths.length + " 份文件");
        if (!(await agent.create?.(title, domain))) return;
        agent.setPaths([]);
        agent.setFilter?.("owner_todo");
      } else {
        agent.setFilter?.("all");
        const fileNames = paths.map((p) => p.split(/[\\/]/).at(-1) || p);
        if (paths.length > 0) {
          if (!readsRecords) {
            agent.setError(
              "尚未开启 Velo 读取本机记录，请点击「转为待办」或「仅记本机」，或在视野中开启记录来源。"
            );
            return;
          }
          const saved = await quickInbox.submit({
            projectId: project?.id,
            domainScope: domain,
            text: input.trim() || `关联文件：${fileNames.join("、")}`,
            files: paths.map((path) => ({ path, copyToProject: false })),
          });
          if (!saved.ok) throw Error(saved.error || "关联文件保存失败，请核对后重试");
        }
        const chatText =
          paths.length > 0
            ? `${input.trim() || "请帮我记录并跟进这份材料"}\n（关联文件：${fileNames.join("、")}）`
            : input.trim();
        if (
          !(await agent.run({
            op: "chat",
            text: chatText,
            focusedCardId: card?.id,
            workId: work?.id,
            focusedTurnId: brief?.id,
            focusedCardIds: brief?.cardIds,
            domain,
          }))
        )
          return;
        if (paths.length > 0) agent.setChatFiles([]);
        agent.setBrief?.(undefined);
      }
      setInput((previous) => (previous === input ? "" : previous));
      if (!chat && enabled) agent.setMode("chat");
      area.current?.focus();
    } catch (error) {
      agent.setError(formatIpcError(error, "保存失败"));
    } finally {
      locked.current = false;
      setSaving(false);
    }
  }
  const placeholder = record
    ? "记在本机，可粘贴截图或拖入文件…"
    : todo
      ? "记下要做的事，或拖入文件…"
      : chat && paths.length > 0
        ? "围绕这些文件吩咐 Velo，或转为待办…"
        : brief
          ? "按编号一起安排…"
          : focused
            ? "继续问这件事…"
            : unavailable
              ? "搜索本机记忆…"
              : "给 Velo 发消息或直接语音吩咐…";
  const scope = domain === "personal" ? "个人" : "工作";
  return (
    <footer className={styles.wrap}>
      <SpeechInlineOverlays speech={speech} compact />
      <div
        className={`${styles.box}${expanded ? ` ${styles.boxExpanded}` : ""}${dragActive ? ` ${styles.dragActive}` : ""}`}
        onDragOver={(e) => {
          if (busy || !e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          if (!dragActive) setDragActive(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          if (dragActive) setDragActive(false);
        }}
        onDrop={() => {
          if (dragActive) setDragActive(false);
        }}
      >
        {chat && brief && (
          <div className={styles.context}>
            <span>一起安排这 {brief.cardIds.length} 项</span>
            <button
              aria-label="取消关联"
              type="button"
              className="vl-icon-button"
              onClick={() => agent.setBrief?.(undefined)}
            >
              <X size={14} />
            </button>
          </div>
        )}
        {(paths.length > 0 || (record && images.length > 0)) && (
          <div className={styles.files}>
            {record &&
              images.map((img) => (
                <button
                  type="button"
                  key={img.id}
                  aria-label={"移除 " + img.fileName}
                  disabled={busy}
                  onClick={() => agent.setImages((old) => old.filter((i) => i.id !== img.id))}
                >
                  <img src={"data:" + img.mimeType + ";base64," + img.dataBase64} alt={img.fileName} />
                  <X size={13} />
                </button>
              ))}
            {paths.map((path) => {
              const inside =
                project &&
                path
                  .replaceAll("\\", "/")
                  .startsWith(project.path.replaceAll("\\", "/").replace(/\/+$/, "") + "/");
              const copy = project && copies[path] === project.id;
              return (
                <div className={styles.file} key={path}>
                  <FileText size={14} />
                  <span title={path}>{path.split(/[\\/]/).at(-1)}</span>
                  {record && project && !inside && (
                    <button
                      type="button"
                      disabled={busy}
                      aria-pressed={!!copy}
                      title={"复制到 " + project.name}
                      onClick={() => agent.setCopies((old) => ({ ...old, [path]: copy ? "" : project.id }))}
                    >
                      {copy ? "复制到 " + project.name : "保留原位"}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={"移除 " + path}
                    onClick={() => removePath(path)}
                  >
                    <X size={13} />
                  </button>
                </div>
              );
            })}
            {chat && paths.length > 0 && (
              <>
                {agent.create && (
                  <button type="button" disabled={busy} onClick={() => change("todo")}>
                    转为待办
                  </button>
                )}
                <button type="button" disabled={busy} onClick={() => change("record")}>
                  仅记本机
                </button>
              </>
            )}
          </div>
        )}
        <div
          className={`${styles.line}${!hasLeading ? ` ${styles.lineNoLeading}` : ""}${expanded ? ` ${styles.lineExpanded}` : ""}`}
        >
          {hasLeading && (
            <div className={styles.leading}>
              {enabled && (
                <button
                  className={styles.mode}
                  type="button"
                  disabled={busy}
                  data-tooltip={chat ? "记一条" : "回到对话"}
                  aria-label={chat ? "记一条" : "回到对话"}
                  onClick={() => change(chat ? "record" : "chat")}
                >
                  {chat ? <NotebookPen size={16} /> : <MessageSquareText size={16} />}
                </button>
              )}
              {!chat && agent.create && (
                <FileMenuButton
                  className={styles.choose}
                  label="记录方式"
                  items={[
                    { label: "记一条", checked: record, disabled: busy, run: () => change("record") },
                    { label: "新建待办", checked: todo, disabled: busy, run: () => change("todo") },
                  ]}
                >
                  <span>{todo ? "待办" : "记录"}</span>
                  <ChevronDown size={12} />
                </FileMenuButton>
              )}
            </div>
          )}
          <textarea
            id="agent-input"
            aria-label={chat ? "给 Velo 发消息" : todo ? "记录待办" : "记一条"}
            placeholder={placeholder}
            ref={area}
            rows={1}
            value={input}
            readOnly={pending || speech.active}
            onPaste={paste}
            onChange={(e) => {
              if (!focused && !agent.domains[current]) setDomain(domain);
              if (!enabled && mode === "chat") agent.setMode("record");
              setInput(e.target.value);
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                !e.shiftKey &&
                !e.altKey &&
                (enterKeyMode === "enter" || e.metaKey || e.ctrlKey)
              ) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className={styles.trailing}>
            {speech.active ? (
              <SpeechVoiceCapsule speech={speech} size="panel" />
            ) : (
              <>
                <button
                  className={styles.mode}
                  type="button"
                  aria-label="添加文件"
                  data-tooltip="添加文件"
                  disabled={busy}
                  onClick={async () => {
                    onPickingFilesChange?.(true);
                    try {
                      attachFiles(agent, await quickInbox.pickFiles(), enabled);
                    } catch (err) {
                      agent.setError(formatIpcError(err, "无法选择文件"));
                    } finally {
                      onPickingFilesChange?.(false);
                    }
                  }}
                >
                  <Paperclip size={16} />
                </button>
                <SpeechMicButton speech={speech} disabled={busy} />
                {!focused ? (
                  <FileMenuButton
                    className={styles.scope}
                    label={"选择范围，当前为" + scope}
                    items={(
                      [
                        { value: "work", label: "工作" },
                        { value: "personal", label: "个人" },
                      ] as const
                    ).map(({ value, label }) => ({
                      label,
                      checked: domain === value,
                      disabled: busy,
                      run: () => setDomain(value),
                    }))}
                  >
                    {scope}
                    <ChevronDown size={12} />
                  </FileMenuButton>
                ) : (
                  domain === "personal" && <span className={styles.scope}>个人</span>
                )}
                <button
                  type="button"
                  disabled={blocked}
                  className={styles.send}
                  aria-label={chat ? "发送给 Velo" : todo ? "保存待办" : "保存记录"}
                  onClick={() => void send()}
                >
                  {chat ? <ArrowUp size={16} strokeWidth={2.2} /> : <Check size={16} strokeWidth={2.2} />}
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </footer>
  );
}
