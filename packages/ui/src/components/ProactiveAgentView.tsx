import { useState, useMemo, useEffect, useLayoutEffect, useRef } from "react";
import { ChevronRight, RefreshCw, Sparkles } from "lucide-react";
import type { VeloAppearanceConfig, VeloAppearancePatch } from "@veloom/shared";
import type { LiteCardView, LiteDomain, LiteTurn } from "@veloom/shared/LoomLite";
import type { CoreState } from "@veloom/shared/LoomCoreTypes";
import type { EnterKeyMode, ProjectRecord } from "@veloom/shared/CoreTypes";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { MarkdownView } from "./MarkdownView.js";
import { Button } from "../primitives/Button.js";
import { VeloFace, VeloHeader, stamp } from "./VeloHeader.js";
import { VeloComposer, attachFiles } from "./VeloComposer.js";
import { openCard, products, VeloProducts, Risk } from "./VeloProducts.js";
import styles from "./ProactiveAgentView.module.css";

const EMPTY_STARTERS = [
  "整理今天工作区的重点进展",
  "每天早上 9:00 给我简报",
  "帮我盯着待回复的事项",
  "盘点目前未完成的待办",
] as const;

export interface VeloProps {
  agent: AgentController;
  snapshot: CoreState | null;
  loadError?: string;
  defaultDomain: LiteDomain;
  project?: Pick<ProjectRecord, "id" | "path" | "name"> | null;
  enterKeyMode: EnterKeyMode;
  running: boolean;
  veloAppearance?: VeloAppearanceConfig;
  onUpdateVeloAppearance?: (patch: VeloAppearancePatch) => void;
  rightPaneOpen?: boolean;
  onToggleRightPane?: () => void;
  scopeRequest?: number;
  onSettings(tab?: "models" | "sources" | "manage" | "updates" | "records" | "plugins"): void;
  onRun(): Promise<void>;
  onRefresh(): Promise<unknown>;
}

function Objects({ cards, agent, turn }: { cards: LiteCardView[]; agent: AgentController; turn: LiteTurn }) {
  const [card] = cards;
  if (!card) return null;
  if (cards.length > 1)
    return (
      <div className={styles.brief}>
        {cards.map((c, i) => (
          <button
            key={c.id}
            type="button"
            aria-pressed={agent.card?.id === c.id}
            className={styles.item}
            onClick={() => openCard(agent, c)}
          >
            <span>{i + 1}.</span>
            <span>
              <b>{c.title}</b>
              {c.dueLabel && <time>{c.dueLabel}</time>}
              {c.preparedSummary && c.preparedSummary !== c.title && <small>{c.preparedSummary}</small>}
              <Risk risk={c.facets.sensitive} />
            </span>
            <ChevronRight size={14} />
          </button>
        ))}
        <button
          type="button"
          className={styles.link}
          onClick={() => {
            agent.focus();
            agent.setBrief({ id: turn.id, cardIds: cards.map((c) => c.id) });
            agent.setMode("chat");
            document.getElementById("agent-input")?.focus();
          }}
        >
          一起安排这 {cards.length} 项
        </button>
      </div>
    );
  const count = products(card).length;
  const { advice, sensitive, chosenOptionId } = card.facets;
  const current = card.state === "open";
  const memory = !!card.facets.memoryInspect && !card.workId;
  const title = memory ? "查看记忆与依据" : card.title;
  const work = agent.view?.work.find((w) => w.id === card.workId);
  const due = card.dueLabel || work?.dueLabel;
  return (
    <>
      {count ? <VeloProducts agent={agent} card={card} /> : <Risk risk={sensitive || work?.sensitive} />}
      <div className={styles.choice}>
        <button
          className={styles.link}
          type="button"
          onClick={() => openCard(agent, card, undefined, memory)}
        >
          {title}
          {count > 2 && <small>查看全部 {count} 份</small>}
          <ChevronRight size={13} />
        </button>
        {due && <time>{due}</time>}
        {!current && !count && <small>{card.state === "superseded" ? "历史版本" : "已处理"}</small>}
        {current &&
          card.workId &&
          advice?.options?.map((o) => (
            <button
              key={o.id}
              type="button"
              aria-pressed={chosenOptionId === o.id}
              className={styles.decision}
              disabled={!!agent.pending || o.id === chosenOptionId}
              title="只更新方案，文件和回信需要另行确认"
              onClick={() => void agent.run({ op: "choose", cardId: card.id, optionId: o.id })}
            >
              {o.title}
            </button>
          ))}
      </div>
    </>
  );
}

function Timeline({ agent, turns }: { agent: AgentController; turns: LiteTurn[] }) {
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
    if (!el || !turns.length) return;
    if (older.current) {
      el.scrollTop = older.current.top + el.scrollHeight - older.current.height;
      older.current = undefined;
    } else if (pinned.current) el.scrollTop = el.scrollHeight;
  }, [turns]);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el || !window.ResizeObserver) return;
    const resize = new ResizeObserver(() => {
      if (pinned.current && !older.current) el.scrollTop = el.scrollHeight;
    });
    resize.observe(el);
    if (el.firstElementChild) resize.observe(el.firstElementChild);
    return () => resize.disconnect();
  }, []);
  useEffect(() => {
    const el = host.current;
    if (!el || !turns.some((t) => t.unread) || !window.IntersectionObserver) return;
    const visibleUnread = new Set<string>();
    const flushVisible = () => {
      if (document.hidden || !document.hasFocus() || !visibleUnread.size) return;
      const turnIds = [...visibleUnread];
      visibleUnread.clear();
      void core.lite({ op: "read", turnIds }).catch(() => {});
    };
    const observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          const id = e.target instanceof HTMLElement ? e.target.dataset.unread : undefined;
          if (!id) continue;
          if (e.isIntersecting) visibleUnread.add(id);
          else visibleUnread.delete(id);
        }
        flushVisible();
      },
      { root: el }
    );
    for (const target of el.querySelectorAll("[data-unread]")) observer.observe(target);
    window.addEventListener("focus", flushVisible);
    document.addEventListener("visibilitychange", flushVisible);
    return () => {
      observer.disconnect();
      window.removeEventListener("focus", flushVisible);
      document.removeEventListener("visibilitychange", flushVisible);
    };
  }, [turns, core]);
  return (
    <div
      ref={host}
      className={styles.scroll}
      role="log"
      aria-label="Velo 对话"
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

        {rows.map(({ turn, cards }, index) => {
          const prev = turns[index - 1];
          const showTime =
            !prev ||
            turn.createdAt - prev.createdAt >= 15 * 60000 ||
            new Date(prev.createdAt).toDateString() !== new Date(turn.createdAt).toDateString();
          return (
            <article
              key={turn.id}
              data-unread={turn.unread ? turn.id : undefined}
              className={turn.role === "user" ? styles.user : styles.turn}
            >
              {showTime && <time className={styles.stamp}>{stamp(turn.createdAt)}</time>}
              {turn.domain === "personal" && <small className={styles.meta}>个人</small>}
              {turn.text &&
                (turn.role === "user" ? (
                  <div className={styles.bubble}>{turn.text}</div>
                ) : (
                  <div className={turn.text.length > 480 ? styles.article : styles.bubble}>
                    <MarkdownView passive content={turn.text} />
                  </div>
                ))}
              <Objects cards={cards} agent={agent} turn={turn} />
            </article>
          );
        })}
      </div>
    </div>
  );
}

const firstVisitKey = "veloom.velo.firstHintSeen";
let seenWithoutStorage = false;

function firstVisit() {
  try {
    return !seenWithoutStorage && !window.localStorage.getItem(firstVisitKey);
  } catch {
    return !seenWithoutStorage;
  }
}

function rememberVisit() {
  try {
    window.localStorage.setItem(firstVisitKey, "1");
  } catch {
    seenWithoutStorage = true;
  }
}

function FirstHint() {
  // Keep the initial decision for this visit, including React's StrictMode effect replay.
  const [show] = useState(firstVisit);
  useEffect(() => {
    if (!show) return;
    function visible() {
      if (document.hidden) return;
      rememberVisit();
      document.removeEventListener("visibilitychange", visible);
    }
    document.addEventListener("visibilitychange", visible);
    visible();
    return () => document.removeEventListener("visibilitychange", visible);
  }, [show]);
  return show ? <p>启用后，直接告诉我跟进什么、何时汇报。</p> : null;
}

export function ProactiveAgentView(props: VeloProps) {
  const { agent, snapshot, running, onRun, onRefresh, onSettings, veloAppearance, loadError } = props;
  const client = useVeloomClient();
  const { view } = agent;
  const [drop, setDrop] = useState(false);
  const [live, setLive] = useState(false);
  const [changing, setChanging] = useState(false);
  useEffect(() => client.loom2.onProgress((report) => setLive(report.status === "running")), [client]);
  const busy = live || running || snapshot?.progress?.status === "running";
  const enabled = snapshot?.options.enabled;
  const returning = !!(
    enabled ||
    view?.turns.length ||
    view?.cards.length ||
    view?.work.length ||
    view?.more ||
    snapshot?.background?.lastScan ||
    snapshot?.actions.length ||
    snapshot?.documents.length ||
    snapshot?.library?.length ||
    snapshot?.matters?.length
  );
  useEffect(() => {
    if (returning && firstVisit()) rememberVisit();
  }, [returning]);
  const hasActiveSource =
    !!snapshot?.options.sources?.some((s) => !s.paused) || !!snapshot?.coverage.some((c) => !c.paused);
  const ready = enabled && !snapshot.options.unavailable && hasActiveSource;
  async function update(operation?: "pause" | "resume") {
    setChanging(true);
    try {
      if (operation) await client.loom2.core.controlBackground(operation);
      else if (busy) await client.loom2.core.cancel();
      else if (!enabled) {
        await client.loom2.core.setEnabled(true);
        rememberVisit();
        const [fresh] = await Promise.all([
          client.loom2.core.overview().catch(() => snapshot),
          agent.refresh(),
          onRefresh(),
        ]);
        const activeNow =
          !!fresh?.options.sources?.some((s) => !s.paused) || !!fresh?.coverage.some((c) => !c.paused);
        if (!activeNow) onSettings("sources");
        return;
      } else if (!ready) {
        onSettings("sources");
        return;
      } else await onRun();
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
      className={styles.page}
      data-palette={veloAppearance?.palette ?? "sky"}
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

        attachFiles(agent, paths, !!enabled, props.defaultDomain);
        document.getElementById("agent-input")?.focus();
      }}
    >
      <VeloHeader {...props} busy={busy} changing={changing} run={update} empty={!view?.turns.length} />
      {issue && (
        <div role="alert" className={styles.alert}>
          <span>{issue}</span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              agent.error || loadError
                ? void Promise.all([agent.refresh(), onRefresh()])
                : onSettings("sources")
            }
          >
            {agent.error || loadError ? "刷新" : "查看视野"}
          </Button>
        </div>
      )}
      {!view ? (
        <div role="status" className={styles.empty}>
          {agent.error ? "暂时无法查看对话" : "正在读取…"}
        </div>
      ) : view.turns.length ? (
        <Timeline agent={agent} turns={view.turns} />
      ) : (
        <div className={styles.empty}>
          <VeloFace {...props} empty busy={busy} />
          {snapshot && !issue && !returning && !busy && <FirstHint />}
          {snapshot && (!enabled || !ready) && (
            <Button
              variant="secondary"
              size="sm"
              disabled={changing || busy}
              onClick={() => (enabled ? onSettings("sources") : void update())}
            >
              {enabled ? "选择读取范围" : "启用 Velo"}
            </Button>
          )}
          {snapshot && enabled && ready && !busy && (
            <Button variant="secondary" size="sm" disabled={changing} onClick={() => void update()}>
              <RefreshCw size={13} />
              立即整理现有来源
            </Button>
          )}
          {snapshot && enabled && !busy && (
            <div className={styles.starters} aria-label="快捷指令示例">
              {EMPTY_STARTERS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className={styles.starter}
                  onClick={() => {
                    agent.setMode("chat");
                    agent.edit(agent.chatKey, {
                      text: prompt,
                      domain: agent.read(agent.chatKey).domain ?? props.defaultDomain,
                    });
                    requestAnimationFrame(() => document.getElementById("agent-input")?.focus());
                  }}
                >
                  <Sparkles size={12} />
                  <span>{prompt}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      <VeloComposer
        {...props}
        enabled={!!enabled}
        readsRecords={snapshot?.options.selection.captures}
        onScope={() => onSettings("sources")}
        unavailable={!!snapshot?.options.unavailable}
      />
    </div>
  );
}
