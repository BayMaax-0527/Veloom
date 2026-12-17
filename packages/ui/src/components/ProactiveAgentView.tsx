import { useState, useEffect, useRef, useLayoutEffect, useMemo } from "react";
import {
  ArrowUp,
  AlertTriangle,
  BellOff,
  ChevronRight,
  FileText,
  ListPlus,
  MessageCircle,
  RefreshCw,
  Settings2,
  Square,
  X,
} from "lucide-react";
import type { VeloAppearanceConfig, VeloAppearancePatch } from "@veloom/shared";
import type { LiteCardView, LiteDomain, LiteWorkView, LiteTurn } from "@veloom/shared/LoomLite";
import type { CoreState } from "@veloom/shared/LoomCoreTypes";
import type { EnterKeyMode } from "@veloom/shared/CoreTypes";
import { type AgentController, type AgentFilter, unfinished } from "../app/UseProactiveAgent.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
import { MarkdownView } from "./MarkdownView.js";
import { AgentHistory } from "./AgentDelivery.js";
import { FileMenuButton } from "./FileActionMenu.js";
import { VeloAppearancePicker } from "./VeloAppearancePicker.js";
import { VeloAvatar } from "./VeloAvatar.js";
import { Button } from "../primitives/Button.js";
import { Popover } from "../primitives/Popover.js";
import styles from "./ProactiveAgentView.module.css";

interface Props {
  agent: AgentController;
  snapshot: CoreState | null;
  loadError?: string;
  defaultDomain: LiteDomain;
  enterKeyMode: EnterKeyMode;
  running: boolean;
  veloAppearance?: VeloAppearanceConfig;
  onUpdateVeloAppearance?: (patch: VeloAppearancePatch) => void;
  onSettings(): void;
  onRun(): Promise<void>;
  onRefresh(): Promise<unknown>;
}
const stamp = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function WorkRow({
  agent,
  work,
  card,
  index,
}: {
  agent: AgentController;
  work?: LiteWorkView;
  card?: LiteCardView;
  index?: number;
}) {
  const label = card?.title || work?.title;
  const sensitive = card?.facets.sensitive || work?.sensitive;
  const note = card?.facets.memoryInspect && !card.workId ? undefined : card?.preparedSummary || work?.note;
  const due = work?.dueLabel || card?.dueLabel || (work?.dueAt && stamp.format(work.dueAt));
  const status =
    card?.state === "superseded" ? "历史版本" : card?.state === "handled" ? "已处理" : card?.statusBadge;
  const active = card ? agent.card?.id === card.id : work?.id === agent.work?.id;
  return (
    <button
      type="button"
      className={styles.row}
      aria-pressed={active}
      onClick={() => {
        const workId = work?.id ?? card?.workId;
        if (workId && (!card || card.state === "prepared" || card.state === "open")) agent.focusWork(workId);
        else agent.focus({ workId, cardId: card?.id });
      }}
    >
      <span className={styles.details}>
        <span className={styles.heading}>
          {index != null && <span className={styles.sequence}>{index + 1}.</span>}
          {label}
          {work?.muted && <BellOff size={13} aria-label="已静音" />}
        </span>
        {((status && status !== label) || due || sensitive) && (
          <span className={styles.meta}>
            {status && status !== label && <span>{status}</span>}
            {due && <time>{due}</time>}
            {sensitive && (
              <span className={styles.warning}>
                <AlertTriangle size={13} />
                含敏感信息
              </span>
            )}
          </span>
        )}
        {note && note !== label && <span className={styles.summary}>{note}</span>}
      </span>
      <ChevronRight size={16} aria-hidden />
    </button>
  );
}

function Timeline({
  agent,
  turns,
  veloAppearance,
}: {
  agent: AgentController;
  turns: LiteTurn[];
  veloAppearance?: VeloAppearanceConfig;
}) {
  const core = useVeloomClient().loom2.core;
  const host = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const older = useRef<{ top: number; height: number } | undefined>(undefined);
  const { view } = agent;
  const rows = useMemo(() => {
    const byTurn = new Map<string, LiteCardView[]>();
    for (const c of view?.cards ?? []) {
      if (!c.turnId || c.state === "dismissed" || c.state === "prepared") continue;
      const list = byTurn.get(c.turnId) ?? [];
      list.push(c);
      byTurn.set(c.turnId, list);
    }
    return turns.map((turn) => ({ turn, cards: byTurn.get(turn.id) ?? [] }));
  }, [turns, view?.cards]);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    if (older.current) {
      el.scrollTop = older.current.top + el.scrollHeight - older.current.height;
      older.current = undefined;
    } else if (pinned.current || turns.at(-1)?.role === "user") el.scrollTop = el.scrollHeight;
  }, [turns]);
  useEffect(() => {
    const el = host.current;
    if (!el || !turns.some((t) => t.unread) || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (document.hidden || !document.hasFocus()) return;
        const turnIds = entries.flatMap((e) =>
          e.isIntersecting && e.target instanceof HTMLElement && e.target.dataset.unread
            ? [e.target.dataset.unread]
            : []
        );
        if (turnIds.length) void core.lite({ op: "read", turnIds }).catch(() => {});
      },
      { root: el }
    );
    for (const target of el.querySelectorAll("[data-unread]")) observer.observe(target);
    return () => observer.disconnect();
  }, [turns, core]);
  return (
    <div
      ref={host}
      className={styles.scroll}
      role="log"
      aria-label="智能体动态"
      onScroll={(e) => {
        const el = e.currentTarget;
        pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 56;
      }}
    >
      <div className={styles.timeline}>
        {view?.more && (
          <Button
            size="sm"
            variant="ghost"
            disabled={!agent.canLoad}
            onClick={() => {
              const el = host.current;
              if (el) older.current = { top: el.scrollTop, height: el.scrollHeight };
              agent.loadMore();
            }}
          >
            {agent.canLoad ? "查看更早的动态" : "可通过提问回查更早的内容"}
          </Button>
        )}
        {rows.map(({ turn, cards }) => (
          <article
            key={turn.id}
            data-unread={turn.unread ? turn.id : undefined}
            className={turn.role === "user" ? styles.user : styles.turn}
          >
            <div className={styles.meta}>
              {turn.role !== "user" && (
                <>
                  <VeloAvatar
                    appearance={veloAppearance}
                    state={turn.unread ? "alert" : "idle"}
                    size={22}
                    showShadow={false}
                  />
                  <strong>Velo</strong>
                </>
              )}
              <time>{stamp.format(turn.createdAt)}</time>
              {turn.domain === "personal" && "个人"}
            </div>
            {turn.role === "user" ? (
              <div className={styles.bubble}>{turn.text}</div>
            ) : (
              <MarkdownView passive content={turn.text} />
            )}
            {cards.length > 0 && (
              <div className={styles.group}>
                {cards.map((c, i) => (
                  <WorkRow key={c.id} agent={agent} card={c} index={cards.length > 1 ? i : undefined} />
                ))}
              </div>
            )}
            {cards.length > 1 && !agent.paths.length && (
              <Button
                className={styles.brief}
                variant="ghost"
                size="sm"
                onClick={() => {
                  agent.focus();
                  agent.setBrief({ id: turn.id, cardIds: cards.map((c) => c.id) });
                  agent.setManual(false);
                  document.getElementById("agent-input")?.focus();
                }}
              >
                一起安排这 {cards.length} 项
              </Button>
            )}
          </article>
        ))}
      </div>
    </div>
  );
}

function Compose({
  agent,
  snapshot,
  defaultDomain,
  enterKeyMode,
}: Pick<Props, "agent" | "snapshot" | "defaultDomain" | "enterKeyMode">) {
  const { manual, setManual, paths, setPaths, card, work, brief, run, setFilter, setDomain } = agent;
  const domain = agent.domain ?? defaultDomain;
  const area = useRef<HTMLTextAreaElement>(null);
  const recording = manual || !!paths.length || !snapshot?.options.enabled;
  const input = recording ? agent.note : agent.input;
  const setInput = recording ? agent.setNote : agent.setInput;
  const focused = recording ? null : brief ? "安排这份简报" : card?.title || work?.title;
  const targetDomain = focused
    ? card?.domain || work?.domain || agent.view?.turns.find((t) => t.id === brief?.id)?.domain
    : domain;
  const blocked = !!agent.pending || !(input.trim() || paths.length);
  useLayoutEffect(() => {
    const el = area.current;
    if (el) {
      el.style.height = "auto";
      if (input) el.style.height = el.scrollHeight + "px";
    }
  }, [input]);
  async function send() {
    if (blocked) return;
    if (recording && (input.trim().length > 500 || paths.length > 40)) {
      agent.setError("一条工作最多记录 500 字和 40 个文件。");
      return;
    }
    if (recording) {
      const title =
        input.trim() ||
        (paths.length === 1
          ? "处理文件 " + paths[0].split(/[\\/]/).at(-1)
          : "处理 " + paths.length + " 份文件");
      const ok = await agent.create(title, domain);
      if (!ok) return;
      agent.focus();
      setManual(false);
      setPaths([]);
      setFilter("owner_todo");
    } else {
      setFilter("all");
      if (
        !(await run({
          op: "chat",
          text: input.trim(),
          focusedCardId: card?.id,
          workId: work?.id,
          focusedTurnId: brief?.id,
          focusedCardIds: brief?.cardIds,
          domain: targetDomain,
        }))
      )
        return;
      agent.setBrief(undefined);
    }
    setInput("");
    area.current?.focus();
  }
  return (
    <div className="composer-wrap">
      <div className="composer-box">
        {focused && (
          <div className={styles.context}>
            <span>关于「{focused}」</span>
            <button
              type="button"
              className="vl-icon-button"
              aria-label="取消关联"
              onClick={() => agent.focus()}
            >
              <X size={14} />
            </button>
          </div>
        )}
        {!!paths.length && (
          <div className={styles.files}>
            {paths.map((p) => (
              <button
                type="button"
                key={p}
                title={p}
                disabled={!!agent.pending}
                className={styles.file}
                onClick={() => setPaths((prev) => prev.filter((x) => x !== p))}
              >
                <FileText size={13} />
                <span>{p.split(/[\\/]/).at(-1)}</span>
                <X size={13} />
              </button>
            ))}
          </div>
        )}
        <textarea
          id="agent-input"
          ref={area}
          rows={1}
          className={"composer-textarea " + styles.input}
          value={input}
          readOnly={!!agent.pending}
          aria-label={recording ? "记录工作" : "与脉络对话"}
          placeholder={
            recording
              ? "记下要做的事，或拖入文件…"
              : brief
                ? "告诉我每一项怎么安排…"
                : focused
                  ? "追问，或告诉我想怎么改…"
                  : snapshot?.options.unavailable
                    ? "搜索本机记忆…"
                    : "问问脉络，或告诉我接下来要做什么…"
          }
          onChange={(e) => {
            if (recording) setManual(true);
            if (!focused && !agent.domain) setDomain(domain);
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
        <div className="composer-footer">
          <div className="composer-tools-left">
            {snapshot?.options.enabled && (
              <button
                type="button"
                className={styles.mode}
                aria-pressed={recording}
                disabled={!!paths.length || !!agent.pending}
                onClick={() => {
                  setManual(!manual);
                  area.current?.focus();
                }}
              >
                {recording ? (
                  <>
                    <MessageCircle size={14} />
                    返回对话
                  </>
                ) : (
                  <>
                    <ListPlus size={15} />
                    记一条
                  </>
                )}
              </button>
            )}
            {!focused && (
              <FileMenuButton
                className={styles.mode}
                label="选择范围"
                items={(
                  [
                    { value: "work", label: "工作" },
                    { value: "personal", label: "个人" },
                  ] as const
                ).map(({ value, label }) => ({
                  label,
                  checked: domain === value,
                  run: () => setDomain(value),
                }))}
              >
                {domain === "personal" ? "个人" : "工作"}
              </FileMenuButton>
            )}
          </div>
          <div className="composer-controls-right">
            {agent.pending === "chat" && (
              <span role="status" className={styles.meta}>
                正在整理…
              </span>
            )}
            <button
              type="button"
              className="composer-send-circle"
              disabled={blocked}
              onClick={() => void send()}
              aria-label={recording ? "保存工作" : "发送给脉络"}
            >
              <ArrowUp size={16} strokeWidth={2.2} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ProactiveAgentView(props: Props) {
  const {
    agent,
    loadError,
    snapshot,
    running,
    veloAppearance,
    onUpdateVeloAppearance,
    onRun,
    onRefresh,
    onSettings,
  } = props;
  const client = useVeloomClient();
  const { view, filter, setFilter } = agent;
  const [drop, setDrop] = useState(false);
  const [live, setLive] = useState(false);
  const [changing, setChanging] = useState(false);
  const [history, setHistory] = useState(false);
  useEffect(() => client.loom2.onProgress((report) => setLive(report.status === "running")), [client]);
  const busy = live || running || snapshot?.progress?.status === "running";
  const enabled = snapshot?.options.enabled;
  const ready =
    enabled &&
    !snapshot.options.unavailable &&
    (!!snapshot.options.sources?.some((s) => !s.paused) || snapshot.coverage.some((c) => !c.paused));
  const lists = useMemo(() => {
    const work = (view?.work ?? []).filter(unfinished);
    return {
      owner_todo: work.filter((w) => w.kind === "owner_todo"),
      awaiting_other: work.filter((w) => w.kind === "awaiting_other"),
    };
  }, [view?.work]);
  const choices: Array<{ id: AgentFilter; label: string; count?: number }> = [
    { id: "all", label: "全部动态" },
    { id: "owner_todo", label: "未完成", count: lists.owner_todo.length },
    { id: "awaiting_other", label: "等待回复", count: lists.awaiting_other.length },
  ];
  const cards = useMemo(
    () =>
      new Map(
        view?.cards.flatMap((c) =>
          c.workId && (c.state === "open" || c.state === "prepared") ? [[c.workId, c] as const] : []
        )
      ),
    [view?.cards]
  );
  async function update() {
    setChanging(true);
    try {
      if (busy) await client.loom2.core.cancel();
      else if (!enabled) await client.loom2.core.setEnabled(true);
      else await onRun();
      await Promise.all([agent.refresh(), onRefresh()]);
    } catch (e) {
      agent.setError(formatIpcError(e, "更新失败"));
    } finally {
      setChanging(false);
    }
  }
  const issue = agent.error || loadError || (enabled && (snapshot.options.unavailable || view?.gaps[0]));
  return (
    <div
      className={"vl-management-page " + styles.page}
      data-drop={drop || undefined}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          setDrop(true);
        }
      }}
      onDragLeave={(event) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)))
          setDrop(false);
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDrop(false);
        if (agent.pending) return;
        const files = Array.from(event.dataTransfer.files);
        const paths = client.quickInbox.getDroppedFilePaths(files);
        if (!paths.length) {
          agent.setError("没有可关联的文件，请重新拖入。");
          return;
        }
        agent.setPaths((old) => [...new Set([...old, ...paths])]);
        document.getElementById("agent-input")?.focus();
      }}
    >
      <div className="vl-catalog-toolbar" role="toolbar" aria-label="智能体操作">
        <div className="vl-catalog-start">
          <ViewFilterStrip
            ariaLabel="筛选动态"
            items={choices.map((item) => ({
              ...item,
              active: item.id === filter,
              onSelect: () => {
                agent.focus();
                setFilter(item.id);
              },
            }))}
          />
        </div>
        <div className="vl-catalog-actions">
          {onUpdateVeloAppearance && (
            <Popover
              align="end"
              ariaLabel="自定义 Velo 形象"
              panelClassName={styles.avatarPickerPanel}
              trigger={({ toggle, ...triggerProps }) => (
                <button
                  type="button"
                  title="自定义 Velo 形象"
                  aria-label="自定义 Velo 形象"
                  className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
                  onClick={toggle}
                  {...triggerProps}
                >
                  <VeloAvatar
                    appearance={veloAppearance}
                    state={busy ? "thinking" : "idle"}
                    size={20}
                    showShadow={false}
                  />
                </button>
              )}
            >
              <VeloAppearancePicker
                variant="popover"
                value={veloAppearance}
                onChange={onUpdateVeloAppearance}
              />
            </Popover>
          )}
          <FileMenuButton
            label="脉络设置与执行记录"
            className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
            items={[
              { label: "脉络设置", run: onSettings },
              { label: "执行记录", run: () => setHistory(true) },
            ]}
          >
            <Settings2 size={15} />
          </FileMenuButton>
          {(busy || ready) && (
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-primary"
              disabled={(changing && !busy) || !!agent.pending}
              onClick={() => void update()}
            >
              {busy ? (
                <>
                  <Square size={13} />
                  停止
                </>
              ) : (
                <>
                  <RefreshCw size={14} />
                  更新脉络
                </>
              )}
            </button>
          )}
        </div>
      </div>
      {issue && (
        <div role="alert" className={styles.alert}>
          <span>{issue}</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              agent.error || loadError ? void Promise.all([agent.refresh(), onRefresh()]) : onSettings()
            }
          >
            {agent.error || loadError ? "刷新" : "查看设置"}
          </Button>
        </div>
      )}
      {!view ? (
        <div role="status" className={styles.empty}>
          {agent.error ? "暂时无法查看动态" : "正在读取动态…"}
        </div>
      ) : filter === "all" ? (
        view.turns.length ? (
          <Timeline agent={agent} turns={view.turns} veloAppearance={veloAppearance} />
        ) : (
          <div className={styles.empty}>
            <VeloAvatar appearance={veloAppearance} state={busy ? "thinking" : "idle"} size={64} />
            <h2>{!enabled ? "让 Velo 了解你的工作" : ready ? "今天想先了解什么？" : "从你关心的工作开始"}</h2>
            <p>
              {!enabled
                ? "启用后，脉络会根据你授权的资料跟进工作。你也可以先在下方手动记录。"
                : ready
                  ? "有需要你决定的事，我会在这里告诉你。"
                  : "选择可读取的资料，随时调整范围。"}
            </p>
            {snapshot && (!enabled || !ready) && (
              <Button
                variant="primary"
                disabled={changing}
                onClick={() => (enabled ? onSettings() : void update())}
              >
                {!enabled ? "启用脉络" : "选择读取范围"}
              </Button>
            )}
          </div>
        )
      ) : lists[filter].length ? (
        <div className={styles.scroll}>
          <div className={styles.list}>
            {lists[filter].map((w) => (
              <WorkRow key={w.id} agent={agent} work={w} card={cards.get(w.id)} />
            ))}
          </div>
        </div>
      ) : (
        <div className={styles.empty}>
          {filter === "owner_todo" ? "没有未完成的工作" : "没有正在等待的回复"}
        </div>
      )}
      <Compose {...props} />
      {history && (
        <AgentHistory cards={view?.cards ?? []} refresh={agent.refresh} close={() => setHistory(false)} />
      )}
    </div>
  );
}
