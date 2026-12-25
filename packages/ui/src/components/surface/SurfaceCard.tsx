import {
  ChevronRight,
  Code2,
  Download,
  Image as ImageIcon,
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
import { useT } from "../../app/UseLocale.js";
import { exportHtmlDocument } from "../CodeFileHtmlActions.js";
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
  const { t } = useT();
  const { session, state, status, canShare } = useSurfaceSession(plan, bridge.location);
  const [source, setSource] = useState(false);
  const [notice, setNotice] = useState("");
  const panelBodyRef = useRef<HTMLDivElement>(null);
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
  const isDefaultPlanTitle = plan.title === "交互面板"; // i18n-allow-cjk: matches SurfaceProtocol fallback title
  const panelTitle = isDefaultPlanTitle ? t("ms.surface.panelTitle") : plan.title;
  const displayTitle = rootCard?.title ?? t("ms.surface.panelTitle");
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
      if (!stageReference(scope, request, plan, changes)) setNotice(t("ms.surface.paramsTooLong"));
    } else if (editing) setNotice(t("ms.surface.localAdjustSwitchScope"));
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
    if (!ok) setNotice(t("ms.surface.panelLocalOnly"));
    return ok;
  };
  const ask =
    canShare && bridge.prefill
      ? async (prompt: string) => {
          if (!(await allow())) return;
          const parameters = changed
            ? t("ms.surface.refAdjustedValues", { values: JSON.stringify(diff.fields) })
            : "";
          if (!latest.current.prefill) return;
          const accepted = await latest.current.prefill(
            t("ms.surface.refPromptTemplate", {
              subject: isDefaultPlanTitle
                ? t("ms.surface.refThisPanel")
                : t("ms.surface.refNamedPanel", { title: plan.title }),
              parameters,
              omitted: diff.omitted ? t("ms.surface.refOmittedNote") : "",
              prompt,
            })
          );
          if (!active.current) return;
          if (accepted !== false) stage({});
          setNotice(accepted === false ? t("ms.surface.draftNotFilled") : t("ms.surface.draftFilled"));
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
  const statusTagText =
    status === "failed"
      ? t("ms.surface.sessionOnly")
      : changed
        ? t("ms.surface.paramsAdjusted")
        : t("ms.surface.panelTitle");

  const exportSurfaceSnapshot = (format: "pdf" | "png") => {
    const bodyEl = panelBodyRef.current;
    if (!bodyEl) return;
    const clone = bodyEl.cloneNode(true) as HTMLDivElement;
    const srcInputs = bodyEl.querySelectorAll("input");
    const dstInputs = clone.querySelectorAll("input");
    srcInputs.forEach((src, i) => {
      const dst = dstInputs[i];
      if (!dst) return;
      if (src.type === "checkbox" || src.type === "radio") {
        if (src.checked) dst.setAttribute("checked", "");
        else dst.removeAttribute("checked");
      } else {
        dst.setAttribute("value", src.value);
      }
    });
    const srcTextareas = bodyEl.querySelectorAll("textarea");
    const dstTextareas = clone.querySelectorAll("textarea");
    srcTextareas.forEach((src, i) => {
      const dst = dstTextareas[i];
      if (dst) dst.textContent = src.value;
    });
    const srcSelects = bodyEl.querySelectorAll("select");
    const dstSelects = clone.querySelectorAll("select");
    srcSelects.forEach((src, i) => {
      const dst = dstSelects[i];
      if (!dst) return;
      for (let j = 0; j < src.options.length && j < dst.options.length; j += 1) {
        if (src.options[j]!.selected) dst.options[j]!.setAttribute("selected", "");
        else dst.options[j]!.removeAttribute("selected");
      }
    });

    const rootEl = document.documentElement;
    const computed = getComputedStyle(rootEl);
    const tokenDecls: string[] = [];
    for (let i = 0; i < computed.length; i += 1) {
      const prop = computed[i]!;
      if (prop.startsWith("--vl-") || prop === "--mono" || prop.startsWith("--font-")) {
        const val = computed.getPropertyValue(prop).trim();
        if (val) tokenDecls.push(`${prop}:${val};`);
      }
    }
    const collectedCss: string[] = [];
    let cssLen = 0;
    for (const sheet of Array.from(document.styleSheets)) {
      let rules: CSSRuleList;
      try {
        rules = sheet.cssRules;
      } catch {
        continue;
      }
      for (const rule of Array.from(rules)) {
        const text = rule.cssText;
        if (!text || text.startsWith("@import")) continue;
        if (cssLen + text.length > 400_000) break;
        collectedCss.push(text);
        cssLen += text.length;
      }
      if (cssLen >= 400_000) break;
    }
    const themeAttr = rootEl.dataset.theme === "dark" ? "dark" : "light";
    const safeTitle = displayTitle.replace(/[<>&"]/g, (ch) =>
      ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === "&" ? "&amp;" : "&quot;"
    );
    const safeCss = collectedCss.join("\n").replace(/<\/style>/gi, "<\\/style>");
    const snapshotHtml = `<!doctype html><html data-theme="${themeAttr}"><head><meta charset="utf-8"><title>${safeTitle}</title><style>:root{${tokenDecls.join("")}}${safeCss}\nbody{margin:24px;background:var(--vl-bg);color:var(--vl-ink);font-family:system-ui,-apple-system,sans-serif;line-height:1.55;font-size:14px}h1.vl-export-title{font-size:18px;font-weight:600;margin:0 0 12px;color:var(--vl-ink)}</style></head><body><h1 class="vl-export-title">${safeTitle}</h1><section class="${styles.panel}" data-veloom-surface="ui" data-embedded="true"><div class="${styles.panelBody}">${clone.innerHTML}</div></section></body></html>`;
    void exportHtmlDocument(snapshotHtml, displayTitle, format, (msg) => setNotice(msg));
  };

  return (
    <section
      className={styles.panel}
      aria-label={panelTitle}
      data-veloom-surface="ui"
      data-tone={rootTone}
      data-density={embedded ? "spacious" : "compact"}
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
            {completed && <span>{t("ms.surface.bracesFixed")}</span>}
          </div>
        </div>
        <div className={styles.headTools}>
          {!embedded && (
            <>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={t("ms.app.exportPdf")}
                title={t("ms.app.exportPdf")}
                disabled={status === "loading" || source}
                onClick={() => exportSurfaceSnapshot("pdf")}
              >
                <Download size={14} strokeWidth={1.75} />
              </button>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label={t("ms.app.exportPng")}
                title={t("ms.app.exportPng")}
                disabled={status === "loading" || source}
                onClick={() => exportSurfaceSnapshot("png")}
              >
                <ImageIcon size={14} strokeWidth={1.75} />
              </button>
            </>
          )}
          <button
            type="button"
            className={styles.iconBtn}
            aria-label={t("ms.surface.resetInitial")}
            title={t("ms.surface.resetInitial")}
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
              aria-label={source ? t("ms.surface.backToPanel") : t("ms.surface.viewSource")}
              title={source ? t("ms.surface.backToPanel") : t("ms.surface.viewSource")}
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
              aria-label={t("ms.surface.openPanelInRightPane")}
              title={t("ms.surface.openPanelInRightPane")}
              onClick={() => expand(panelTitle)}
            >
              <PanelRightOpen size={14} strokeWidth={1.75} />
            </button>
          )}
        </div>
      </header>
      <div ref={panelBodyRef} className={styles.panelBody}>
        {source ? (
          <pre className={styles.source}>
            <code>{code}</code>
          </pre>
        ) : status === "loading" ? (
          <div role="status" className={styles.loadingHint}>
            {t("ms.surface.restoringParams")}
          </div>
        ) : (
          <ErrorBoundary variant="inline" resetKey={code} title={t("ms.surface.panelCannotRender")}>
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
            {completed && t("ms.surface.jsonBracesFixedPrefix")}
            {status === "failed"
              ? t("ms.surface.syncFailedSessionOnly")
              : status === "pending"
                ? t("ms.surface.saving")
                : notice ||
                  (changed && bridge.location
                    ? t("ms.surface.paramsSavedLocally")
                    : t("ms.surface.localCompute"))}
          </small>
        </div>
        {ask && !source && (
          <div className={styles.footRight}>
            <button
              type="button"
              className={`${styles.footBtn} ${changed ? styles.footBtnAccent : styles.footBtnSoft}`}
              onClick={() => void ask(t("ms.surface.askContinueAnalysis"))}
            >
              <MessageSquarePlus size={13} strokeWidth={1.75} />
              {t("ms.surface.quoteToDraft")}
            </button>
          </div>
        )}
      </footer>
    </section>
  );
}
export default function SurfaceCard(props: SurfaceProps) {
  const { t } = useT();
  const parsed = useMemo(() => {
    try {
      return parseSurfaceReply(props.code);
    } catch (e) {
      return e instanceof Error ? e.message : t("ms.surface.parseFailed");
    }
  }, [props.code, t]);
  if (typeof parsed === "string")
    return (
      <details className={styles.error}>
        <summary className={styles.errorSummary}>
          <span>{t("ms.surface.errorViewSource", { error: parsed })}</span>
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
