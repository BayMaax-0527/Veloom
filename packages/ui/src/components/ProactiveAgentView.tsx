import { useState, useMemo, useEffect, useLayoutEffect, useRef } from "react";
import { ChevronRight } from "lucide-react";
import type { VeloAppearanceConfig, VeloAppearancePatch } from "@veloom/shared";
import type { LiteCardView, LiteDomain, LiteTurn } from "@veloom/shared/LoomLite";
import type { CoreState } from "@veloom/shared/LoomCoreTypes";
import type { EnterKeyMode, ProjectRecord } from "@veloom/shared/CoreTypes";
import type { AgentController } from "../app/UseProactiveAgent.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { useVeloomClient } from "../services/VeloomClient.js";
import { MarkdownView } from "./MarkdownView.js";
import { VeloAvatar } from "./VeloAvatar.js";
import { Button } from "../primitives/Button.js";
import { VeloHeader, stamp } from "./VeloHeader.js";
import { VeloComposer, attachFiles } from "./VeloComposer.js";
import { openCard, products, VeloProducts, Risk } from "./VeloProducts.js";
import type { LoomSettingsSubTab } from "./SettingsLoomSection.js";
import styles from "./ProactiveAgentView.module.css";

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
  onSettings(tab?: LoomSettingsSubTab): void;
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
    if (!el) return;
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
  const ready =
    enabled &&
    !snapshot.options.unavailable &&
    (!!snapshot.options.sources?.some((s) => !s.paused) || snapshot.coverage.some((c) => !c.paused));
  async function update(operation?: "pause" | "resume") {
    setChanging(true);
    try {
      if (operation) await client.loom2.core.controlBackground(operation);
      else if (busy) await client.loom2.core.cancel();
      else if (!enabled) await client.loom2.core.setEnabled(true);
      else if (!ready) {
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

        attachFiles(agent, paths);
        document.getElementById("agent-input")?.focus();
      }}
    >
      <VeloHeader
        {...props}
        busy={busy}
        changing={changing}
        run={update}
        empty={!!view && !view.turns.length}
      />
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
            {agent.error || loadError ? "刷新" : "查看设置"}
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
          <VeloAvatar
            appearance={veloAppearance}
            state={busy ? "thinking" : "idle"}
            animated={busy}
            size={116}
          />
          <h2>{!enabled ? "你好，我是 Velo" : ready ? "今天想先了解什么？" : "从你关心的工作开始"}</h2>
          <p>
            {!enabled
              ? "你可以先记一条，或启用 Velo，让我跟进你授权的工作。"
              : ready
                ? "有需要你决定的事，我会在这里告诉你。"
                : "选择我可以读取的资料，随时调整范围。"}
          </p>
          {snapshot && (!enabled || !ready) && (
            <Button
              variant="primary"
              disabled={changing}
              onClick={() => (enabled ? onSettings("sources") : void update())}
            >
              {enabled ? "选择读取范围" : "启用 Velo"}
            </Button>
          )}
        </div>
      )}
      <VeloComposer
        {...props}
        enabled={!!enabled}
        readsRecords={snapshot?.options.selection.captures}
        unavailable={!!snapshot?.options.unavailable}
      />
    </div>
  );
}
