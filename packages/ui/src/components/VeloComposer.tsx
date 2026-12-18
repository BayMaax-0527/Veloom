import { getVeloDisplayName } from "@veloom/shared";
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
import { type MutableRefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatIpcError } from "../app/ErrorMessages.js";
import type { AgentController } from "../app/UseProactiveAgent.js";
import type { useVeloDrafts } from "../app/UseVeloDrafts.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { computeNextQuickBarExpanded } from "./ComposerHelpers.js";
import { FileMenuButton } from "./FileActionMenu.js";
import { pushFloatingToast } from "./FloatingToast.js";
import type { VeloProps } from "./ProactiveAgentView.js";
import { SpeechInlineOverlays, SpeechMicButton, SpeechVoiceCapsule } from "./SpeechVoiceBar.js";
import { useSpeechRecorder } from "./UseSpeechRecorder.js";
import styles from "./VeloComposer.module.css";

type Drafts = ReturnType<typeof useVeloDrafts> &
  Pick<AgentController, "setError" | "pending"> &
  Partial<Pick<AgentController, "focusedDomain" | "selection" | "brief">>;
type Conversation = Drafts &
  Partial<Pick<AgentController, "card" | "work" | "setBrief" | "create" | "setFilter">> &
  Pick<AgentController, "run">;
type ComposerProps = Pick<VeloProps, "enterKeyMode" | "defaultDomain" | "project" | "veloAppearance"> & {
  agent: Conversation;
  enabled: boolean;
  readsRecords?: boolean;
  onScope: () => void;
  unavailable?: boolean;
  onSpeechActiveChange?: (active: boolean) => void;
  cancelSpeechRef?: MutableRefObject<(() => void) | null>;
  onPickingFilesChange?: (picking: boolean) => void;
};

export function attachFiles(
  agent: Drafts,
  paths: string[],
  enabled: boolean,
  defaultDomain: VeloProps["defaultDomain"]
) {
  if (!paths.length || agent.locked.current) return;
  const { mode: effectiveMode, key, draft } = agent.current(enabled);
  const todo = effectiveMode === "todo";
  const chat = effectiveMode === "chat";
  if (chat && (agent.selection || agent.brief) && !agent.focusedDomain)
    return agent.setError("尚未确认当前事项的范围，请稍后重试。");
  const limit = todo ? 40 : 8;
  const limitMsg = todo
    ? "一条待办最多关联 40 个文件。"
    : chat
      ? "单次对话最多关联 8 个文件。"
      : "一条记录最多附带 8 个文件。";
  const next = [...new Set([...draft.paths, ...paths])];
  if (next.length > limit) return agent.setError(limitMsg);
  if (next.length === draft.paths.length) return;
  agent.edit(key, { paths: next, domain: draft.domain ?? ((chat && agent.focusedDomain) || defaultDomain) });
  if (!chat && !todo) agent.openRecord();
}

export function VeloComposer({
  agent,
  enabled,
  readsRecords,
  onScope,
  unavailable,
  defaultDomain,
  enterKeyMode,
  project,
  veloAppearance,
  onSpeechActiveChange,
  cancelSpeechRef,
  onPickingFilesChange,
}: ComposerProps) {
  const { brief, card, work } = agent;
  const { quickInbox } = useVeloomClient();
  const area = useRef<HTMLTextAreaElement>(null);
  const { saving, setSaving, locked } = agent;
  const [reading, setReading] = useState(0);
  const [submittingChat, setSubmittingChat] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const collapsedWidthRef = useRef<number>(0);
  const measureCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const { mode: current, key, draft } = agent.current(enabled);
  const { text: input, paths, images, copies, receipt } = draft;
  const chat = current === "chat",
    todo = current === "todo",
    record = current === "record";
  const focused = chat && (brief || agent.selection);
  const domain = (focused && agent.focusedDomain) || draft.domain || defaultDomain;
  const setDomain = (value: typeof domain) => {
    if (value !== domain) agent.edit(key, { domain: value });
  };
  const setInput = (text: string) => agent.edit(key, { text, domain });
  const removePath = (target: string) => {
    agent.edit(key, { paths: paths.filter((p) => p !== target), copies: { ...copies, [target]: "" } });
  };
  const pending = saving || !!agent.pending || (!!focused && !agent.focusedDomain);
  const speech = useSpeechRecorder({
    value: input,
    onChange: setInput,
    scopeKey: key,
    readScopedValue: (owner) => agent.read(owner).text,
    onChangeScopedValue: (owner, text) =>
      agent.edit(owner, (old) => ({ text, domain: old.domain ?? (owner === key ? domain : undefined) })),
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
  function change(next: typeof current) {
    if (busy || current === next) return;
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
    const destination = agent.current(false);
    if (files.length + destination.draft.images.length > 6 || files.some((f) => f.size > 15 * 1024 * 1024)) {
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
        const image = {
          id: crypto.randomUUID(),
          fileName: file.name || "截图.png",
          mimeType: file.type,
          dataBase64,
        };
        agent.edit(destination.key, (prev) => ({
          images: [...prev.images, image],
          domain: prev.domain ?? domain,
        }));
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
      let sent = draft;
      if (record) {
        const result = await quickInbox.submit({
          projectId: project?.id,
          domainScope: domain,
          text: input.trim(),
          images: images.map(({ fileName, mimeType, dataBase64 }) => ({ fileName, mimeType, dataBase64 })),
          files: paths.map((path) => ({ path, copyToProject: !!project && copies[path] === project.id })),
        });
        if (!result.ok) throw Error(result.error || "记录未保存");
        pushFloatingToast(readsRecords && enabled ? "已记在本机，Loomi 会按授权范围整理" : "已记在本机", {
          tone: "success",
        });
      } else if (todo) {
        if (input.trim().length > 500) return agent.setError("一条待办最多 500 字。");
        const title =
          input.trim() ||
          (paths.length === 1
            ? "处理文件 " + paths[0].split(/[\\/]/).at(-1)
            : "处理 " + paths.length + " 份文件");
        if (!(await agent.create?.(title, domain, paths))) return;
        agent.setFilter?.("owner_todo");
      } else {
        agent.setFilter?.("all");
        const fileNames = paths.map((p) => p.split(/[\\/]/).at(-1) || p);
        if (paths.length > 0) {
          if (!readsRecords) {
            agent.setError("尚未开启 Loomi 读取本机记录，可转为待办，或在视野中开启记录来源。");
            return;
          }
          if (!receipt) {
            const saved = await quickInbox.submit({
              projectId: project?.id,
              domainScope: domain,
              text: input.trim() || `关联文件：${fileNames.join("、")}`,
              files: paths.map((path) => ({ path, copyToProject: false })),
            });
            if (!saved.ok) throw Error(saved.error || "关联文件保存失败，请核对后重试");
            sent = agent.markSaved(key, draft, domain, saved.entryId);
          }
        }
        const isReceiptRetry = Boolean(receipt);
        const chatText =
          paths.length > 0
            ? `${input.trim() || "请帮我记录并跟进这份材料"}\n（关联文件：${fileNames.join("、")}）`
            : input.trim();
        if (!isReceiptRetry) setSubmittingChat(true);
        const ok = await agent.run({
          op: "chat",
          text: chatText,
          focusedCardId: card?.id,
          workId: work?.id,
          focusedTurnId: brief?.id,
          focusedCardIds: brief?.cardIds,
          domain,
        });
        if (!ok) {
          setSubmittingChat(false);
          return;
        }
        if (brief) agent.setBrief?.((old) => (old === brief ? undefined : old));
      }
      agent.finish(key, sent);
      setSubmittingChat(false);
      if (!chat && enabled) agent.setMode("chat");
      area.current?.focus();
    } catch (error) {
      setSubmittingChat(false);
      agent.setError(formatIpcError(error, "保存失败"));
    } finally {
      locked.current = false;
      setSaving(false);
    }
  }
  const veloName = getVeloDisplayName(veloAppearance);
  const placeholder = record
    ? "记在本机，可粘贴截图或拖入文件…"
    : todo
      ? "记下要做的事，或拖入文件…"
      : chat && paths.length > 0
        ? "输入问题，或转为待办…"
        : brief
          ? "按编号一起安排…"
          : focused
            ? "继续问这件事…"
            : unavailable
              ? "搜索本机记忆…"
              : `给 ${veloName} 发消息或直接语音吩咐…`;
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
        {!submittingChat && (paths.length > 0 || (record && images.length > 0)) && (
          <div className={styles.files}>
            {chat && (
              <button type="button" disabled={busy} onClick={onScope} title={`查看 ${veloName} 读取范围`}>
                {!readsRecords
                  ? "未开启记录读取，查看授权"
                  : receipt
                    ? "本轮只附文件名，不附正文"
                    : "发送时记在本机 · 本轮只附文件名"}
              </button>
            )}
            {record &&
              images.map((img) => (
                <button
                  type="button"
                  key={img.id}
                  aria-label={"移除 " + img.fileName}
                  disabled={busy}
                  onClick={() => agent.edit(key, { images: images.filter((i) => i.id !== img.id) })}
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
                      onClick={() =>
                        agent.edit(key, { copies: { ...copies, [path]: copy ? "" : project.id } })
                      }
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
                  <button type="button" disabled={busy} onClick={() => agent.transfer("todo", domain)}>
                    转为待办
                  </button>
                )}
                {!receipt && (
                  <button type="button" disabled={busy} onClick={() => agent.transfer("record", domain)}>
                    仅记本机
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {chat && !submittingChat && receipt && (
          <div className={styles.context} role="status">
            <span>{pending ? "已记在本机，正在等待回答…" : "已记在本机，回答未完成"}</span>
            <button type="button" className={styles.scope} disabled={blocked} onClick={() => void send()}>
              重试回答
            </button>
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
            aria-label={chat ? `给 ${veloName} 发消息` : todo ? "记录待办" : "记一条"}
            placeholder={placeholder}
            ref={area}
            rows={1}
            value={chat && submittingChat ? "" : input}
            readOnly={pending || speech.active}
            onPaste={paste}
            onChange={(e) => {
              if (!enabled && record && !draft.source) agent.setMode("record");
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
                      attachFiles(agent, await quickInbox.pickFiles(), enabled, defaultDomain);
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
                  <span className={styles.scope}>{agent.focusedDomain ? scope : "待确认"}</span>
                )}
                <button
                  type="button"
                  disabled={blocked}
                  className={styles.send}
                  aria-label={chat ? `发送给 ${veloName}` : todo ? "保存待办" : "保存记录"}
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
