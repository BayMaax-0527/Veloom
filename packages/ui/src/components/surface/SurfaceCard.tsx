import {
  ChevronRight,
  Code2,
  MessageSquarePlus,
  PanelRightOpen,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildSurfaceStateDiff,
  parseSurfaceReply,
  resolveWidget,
  shareableSurfaceState,
  type SurfacePlan,
  type SurfaceState,
} from "@veloom/shared/surface/SurfaceProtocol.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import { SurfaceRegistry } from "./SurfaceRegistry.js";
import { type SurfaceBridge, useSurfaceSession } from "./SurfaceSession.js";
import { chatScope, stageReference } from "./SurfaceReferences.js";
import styles from "./Surface.module.css";

interface SurfaceProps {
  code: string;
  bridge: SurfaceBridge;
  expand?: (title: string) => void;
  embedded?: boolean;
}
function Panel({
  plan,
  code,
  bridge,
  expand,
  embedded = false,
  completed,
}: SurfaceProps & { plan: SurfacePlan; completed: boolean }) {
  const { session, state, status, canShare } = useSurfaceSession(plan, bridge.location);
  const [source, setSource] = useState(false);
  const [notice, setNotice] = useState("");
  const latest = useRef(bridge);
  const active = useRef(false);
  useEffect(() => {
    latest.current = bridge;
  });
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  const diff = buildSurfaceStateDiff(plan, state);
  const changed = Object.keys(diff.fields).length > 0 || diff.omitted > 0;
  const publishable = useMemo(() => shareableSurfaceState(plan, state), [plan, state]);
  const rootRaw = plan.source.elements[plan.tree.root];
  const rootCard = useMemo(() => {
    if (!rootRaw || rootRaw.type !== "Card") return null;
    const resolved = resolveWidget(rootRaw, state, publishable);
    return resolved?.type === "Card" && !resolved.props.collapsible ? resolved.props : null;
  }, [rootRaw, state, publishable]);
  const hoistRootCard = Boolean(rootCard);
  const displayTitle = rootCard?.title ?? "交互面板";
  const rootTone = rootCard?.tone;
  const iconToneCls =
    rootTone === "warn"
      ? styles.headIconWarn
      : rootTone === "danger"
        ? styles.headIconDanger
        : rootTone === "success"
          ? styles.headIconSuccess
          : "";
  function stage(changes: SurfaceState) {
    const request = session.source;
    if (!request || !canShare) return;
    const editing = Object.keys(changes).length > 0;
    const scope =
      request.owner.kind === "chat"
        ? chatScope(request.owner.sessionId, bridge.location?.quick)
        : bridge.referenceScope?.(editing);
    if (scope) {
      if (!stageReference(scope, request, plan, changes)) setNotice("参数过长，未自动引用");
    } else if (editing) setNotice("仅本地调整，请切回对应范围后引用");
  }
  function update(changes?: SurfaceState) {
    const snapshot = session.update(changes);
    if (snapshot) {
      setNotice("");
      stage(snapshot);
    }
  }
  const allow = async () => {
    const current = latest.current;
    const ok = await session.allowShare();
    if (!active.current || current.draftKey !== latest.current.draftKey || state !== session.current().state)
      return false;
    if (!ok) setNotice("当前面板仅可在本机使用");
    return ok;
  };
  const ask =
    canShare && bridge.prefill
      ? async (prompt: string) => {
          if (!(await allow())) return;
          const parameters = changed ? "，调整值 " + JSON.stringify(diff.fields) : "";
          if (!latest.current.prefill) return;
          const accepted = await latest.current.prefill(
            (plan.title === "交互面板" ? "参考这张交互面板" : "参考交互面板「" + plan.title + "」") +
              parameters +
              (diff.omitted ? "（部分参数未引用）" : "") +
              "。" +
              prompt
          );
          if (!active.current) return;
          if (accepted !== false) stage({});
          setNotice(accepted === false ? "未填入，请核对当前草稿范围" : "已填入草稿，可编辑后发送");
        }
      : undefined;
  const actions: SurfaceBridge = {
    domain: bridge.domain,
    promote:
      canShare && (bridge.promote || bridge.allowChatTodo)
        ? async (title, domain) => {
            if (!(await allow())) return false;
            const source = latest.current;
            if (source.allowChatTodo) return session.promoteChat(title, domain);
            return !!(await source.promote?.(title, domain));
          }
        : undefined,
  };
  const statusTagCls = status === "failed" ? styles.tagWarn : changed ? styles.tagSuccess : styles.tagAccent;
  const statusTagText = status === "failed" ? "仅本次有效" : changed ? "已调参" : "交互面板";

  return (
    <section
      className={styles.panel}
      aria-label={plan.title}
      data-veloom-surface="ui"
      data-tone={rootTone}
      data-embedded={embedded ? "true" : undefined}
    >
      <header className={styles.head}>
        <span className={`${styles.headIcon} ${iconToneCls}`} aria-hidden="true">
          <SlidersHorizontal size={15} strokeWidth={1.75} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.headTitle}>{displayTitle}</span>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${statusTagCls}`}>
              <span className={styles.statusDot} />
              {statusTagText}
            </span>
            {rootCard?.badge && <span className={styles.tag}>{rootCard.badge}</span>}
            {completed && <span>已校正括号</span>}
          </div>
        </div>
        <div className={styles.headTools}>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label="恢复初始值"
            title="恢复初始值"
            onClick={() => {
              update();
              setNotice("");
            }}
            disabled={status === "loading" || source}
          >
            <RotateCcw size={14} strokeWidth={1.75} />
          </button>
          {!embedded && (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={source ? "返回面板" : "查看源码"}
              title={source ? "返回面板" : "查看源码"}
              aria-pressed={source}
              onClick={() => setSource(!source)}
            >
              <Code2 size={14} strokeWidth={1.75} />
            </button>
          )}
          {expand && (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label="在右栏打开面板"
              title="在右栏打开面板"
              onClick={() => expand(plan.title)}
            >
              <PanelRightOpen size={14} strokeWidth={1.75} />
            </button>
          )}
        </div>
      </header>
      <div className={styles.panelBody}>
        {source ? (
          <pre className={styles.source}>
            <code>{code}</code>
          </pre>
        ) : status === "loading" ? (
          <div role="status" className={styles.loadingHint}>
            正在恢复参数…
          </div>
        ) : (
          <ErrorBoundary variant="inline" resetKey={code} title="面板无法显示">
            {rootCard?.subtitle && <p className={styles.headSub}>{rootCard.subtitle}</p>}
            <SurfaceRegistry
              plan={plan}
              state={state}
              update={update}
              bridge={actions}
              ask={ask}
              hoistRootCard={hoistRootCard}
            />
          </ErrorBoundary>
        )}
      </div>
      <footer className={styles.foot}>
        <div className={styles.footLeft}>
          <small role="status" className={styles.footHint}>
            {completed && "已校正 JSON 末尾括号 · "}
            {status === "failed"
              ? "无法同步，当前修改仅本次有效"
              : status === "pending"
                ? "正在保存…"
                : notice || (changed && bridge.location ? "参数已在本机保存" : "本地计算")}
          </small>
        </div>
        {ask && !source && (
          <div className={styles.footRight}>
            <button
              type="button"
              className={`${styles.footBtn} ${changed ? styles.footBtnAccent : styles.footBtnSoft}`}
              onClick={() => void ask("请按当前参数继续分析。")}
            >
              <MessageSquarePlus size={13} strokeWidth={1.75} />
              引用到草稿
            </button>
          </div>
        )}
      </footer>
    </section>
  );
}
export default function SurfaceCard(props: SurfaceProps) {
  const parsed = useMemo(() => {
    try {
      return parseSurfaceReply(props.code);
    } catch (e) {
      return e instanceof Error ? e.message : "面板解析失败";
    }
  }, [props.code]);
  if (typeof parsed === "string")
    return (
      <details className={styles.error}>
        <summary className={styles.errorSummary}>
          <span>{parsed} · 查看源码</span>
          <ChevronRight size={14} strokeWidth={1.75} className={styles.chevron} aria-hidden="true" />
        </summary>
        <pre className={styles.source}>
          <code>{props.code}</code>
        </pre>
      </details>
    );
  return (
    <Panel
      key={JSON.stringify(props.bridge.location) + props.code}
      plan={parsed.plan}
      completed={parsed.completed}
      {...props}
    />
  );
}
