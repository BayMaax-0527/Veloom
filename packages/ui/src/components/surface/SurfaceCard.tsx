import {
  buildSurfaceStateDiff,
  parseSurfaceReply,
  resolveWidget,
  type SurfacePlan,
  type SurfaceState,
  shareableSurfaceState,
} from "@veloom/shared/surface/SurfaceProtocol.js";
import {
  ChevronRight,
  Code2,
  Download,
  Image as ImageIcon,
  MessageSquarePlus,
  PanelRightOpen,
  RotateCcw,
  SlidersHorizontal,
  Sparkles,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../app/UseLocale.js";
import { exportHtmlDocument } from "../CodeFileHtmlActions.js";
import { ErrorBoundary } from "../ErrorBoundary.js";
import styles from "./Surface.module.css";
import { chatScope, stageReference } from "./SurfaceReferences.js";
import { SurfaceRegistry } from "./SurfaceRegistry.js";
import { type SurfaceBridge, useSurfaceSession } from "./SurfaceSession.js";

const CANONICAL_EXPORT_LAYER_ORDER = "@layer tokens, base, vendor, components, themes, overrides;";
const SURFACE_EXPORT_CSS_BUDGET = 400_000;

function splitSelectorList(selectorText: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < selectorText.length; i += 1) {
    const ch = selectorText[i]!;
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const slice = selectorText.slice(start, i).trim();
      if (slice) parts.push(slice);
      start = i + 1;
    }
  }
  const tail = selectorText.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function stripNotPseudoArgs(selector: string): string {
  let out = "";
  let i = 0;
  while (i < selector.length) {
    if (selector.startsWith(":not(", i)) {
      let depth = 1;
      i += 5;
      while (i < selector.length && depth > 0) {
        if (selector[i] === "(") depth += 1;
        else if (selector[i] === ")") depth -= 1;
        i += 1;
      }
      continue;
    }
    out += selector[i]!;
    i += 1;
  }
  return out;
}

function selectorBranchMatchesSnapshot(
  branch: string,
  cssText: string,
  usedClasses: ReadonlySet<string>,
  usedDataAttrs: ReadonlySet<string>
): boolean {
  const trimmed = branch.trim();
  if (!trimmed) return false;

  const withoutNot = stripNotPseudoArgs(trimmed);
  const dataAttrsInBranch: string[] = [];
  const withoutAttrBlocks = withoutNot.replace(/\[([^\]]*)\]/g, (_m, inner: string) => {
    const attrName =
      inner
        .trim()
        .split(/[\s=~|^$*]/)[0]
        ?.toLowerCase() ?? "";
    if (attrName.startsWith("data-")) dataAttrsInBranch.push(attrName);
    return "";
  });

  const classesInBranch: string[] = [];
  const classRe = /\.([A-Za-z_-][A-Za-z0-9_-]*)/g;
  let m = classRe.exec(withoutAttrBlocks);
  while (m !== null) {
    classesInBranch.push(m[1]!);
    m = classRe.exec(withoutAttrBlocks);
  }

  if (classesInBranch.length > 0) {
    return classesInBranch.every((cls) => usedClasses.has(cls));
  }

  if (/^(?::root|html|\[data-theme\b)/i.test(trimmed)) {
    return /--(?:vl-|font-|mono\b)|color-scheme\s*:/i.test(cssText);
  }

  if (dataAttrsInBranch.length > 0) {
    return dataAttrsInBranch.some((attr) => attr !== "data-theme" && usedDataAttrs.has(attr));
  }

  return false;
}

function isGroupingRule(rule: CSSRule): rule is CSSRule & { cssRules: CSSRuleList } {
  return "cssRules" in rule && rule.cssRules != null;
}

function isStyleRule(rule: CSSRule): rule is CSSStyleRule {
  return "selectorText" in rule && typeof (rule as CSSStyleRule).selectorText === "string";
}

function isKeyframesRule(rule: CSSRule): rule is CSSKeyframesRule {
  return (
    "name" in rule &&
    typeof (rule as CSSKeyframesRule).name === "string" &&
    rule.cssText.startsWith("@keyframes")
  );
}

function extractReferencedKeyframes(cssText: string, out: Set<string>): void {
  const animRe = /animation(?:-name)?\s*:\s*([^;{}]+)/gi;
  let m = animRe.exec(cssText);
  while (m !== null) {
    const tokens = m[1]!.split(/[\s,]+/);
    for (const token of tokens) {
      const clean = token.trim();
      if (/^[A-Za-z_-][A-Za-z0-9_-]*$/.test(clean)) out.add(clean);
    }
    m = animRe.exec(cssText);
  }
}

function filterCssRulesRecursive(
  rules: ArrayLike<CSSRule>,
  usedClasses: ReadonlySet<string>,
  usedDataAttrs: ReadonlySet<string>,
  keyframesMap: Map<string, string>,
  referencedKeyframes: Set<string>
): string[] {
  const matched: string[] = [];
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (!rule) continue;
    const text = rule.cssText;
    if (!text || text.startsWith("@import")) continue;

    if (isKeyframesRule(rule)) {
      keyframesMap.set(rule.name, text);
      continue;
    }

    if (isStyleRule(rule)) {
      const branches = splitSelectorList(rule.selectorText);
      if (branches.some((b) => selectorBranchMatchesSnapshot(b, text, usedClasses, usedDataAttrs))) {
        matched.push(text);
        extractReferencedKeyframes(text, referencedKeyframes);
      }
      continue;
    }

    if (isGroupingRule(rule)) {
      const inner = filterCssRulesRecursive(
        rule.cssRules,
        usedClasses,
        usedDataAttrs,
        keyframesMap,
        referencedKeyframes
      );
      if (inner.length > 0) {
        const braceIdx = text.indexOf("{");
        if (braceIdx > 0) {
          const prelude = text.slice(0, braceIdx).trim();
          matched.push(`${prelude} {\n${inner.join("\n")}\n}`);
        } else {
          matched.push(...inner);
        }
      }
    }
  }
  return matched;
}

/**
 * Selectively collects CSS rules actually used by the exported Surface snapshot
 * across all loaded stylesheets (including lazy CSS Modules emitted after
 * `index-*.css`), so large global `Theme.css` sheets never starve Surface/Chart
 * styles out of the export budget.
 */
export function collectSurfaceExportCss(
  rootClasses: Iterable<string>,
  cloneEl: Element,
  styleSheets: ArrayLike<CSSStyleSheet>,
  maxBytes = SURFACE_EXPORT_CSS_BUDGET
): string {
  const usedClasses = new Set<string>();
  for (const raw of rootClasses) {
    for (const token of raw.split(/\s+/)) {
      if (token) usedClasses.add(token);
    }
  }
  const usedDataAttrs = new Set<string>(["data-veloom-surface", "data-embedded"]);
  const collectElementTokens = (el: Element) => {
    for (const cls of Array.from(el.classList)) {
      if (cls) usedClasses.add(cls);
    }
    for (const attr of Array.from(el.attributes)) {
      if (attr.name.startsWith("data-")) usedDataAttrs.add(attr.name.toLowerCase());
    }
  };
  collectElementTokens(cloneEl);
  for (const el of Array.from(cloneEl.querySelectorAll("*"))) {
    collectElementTokens(el);
  }

  const keyframesMap = new Map<string, string>();
  const referencedKeyframes = new Set<string>();
  const sheetChunks: Array<{ isEntryBundle: boolean; css: string }> = [];

  for (let s = 0; s < styleSheets.length; s += 1) {
    const sheet = styleSheets[s];
    if (!sheet) continue;
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      continue;
    }
    const matched = filterCssRulesRecursive(
      rules,
      usedClasses,
      usedDataAttrs,
      keyframesMap,
      referencedKeyframes
    );
    if (matched.length === 0) continue;
    const href = typeof sheet.href === "string" ? sheet.href : "";
    const isEntryBundle = /\/index-[^/]+\.css(?:[?#]|$)/i.test(href);
    sheetChunks.push({ isEntryBundle, css: matched.join("\n") });
  }

  const keyframeRules: string[] = [];
  for (const name of referencedKeyframes) {
    const kf = keyframesMap.get(name);
    if (kf) keyframeRules.push(kf);
  }

  const allInCascadeOrder = [...sheetChunks.map((c) => c.css), ...keyframeRules];
  const totalLen = allInCascadeOrder.reduce((sum, item) => sum + item.length + 1, 0);
  if (totalLen <= maxBytes) {
    return allInCascadeOrder.join("\n");
  }

  // If filtered rules ever exceed budget, prioritize lazy CSS Modules (Surface/Chart/Primitives)
  // over the global entry bundle so component styles are never starved.
  const prioritized = [
    ...sheetChunks.filter((c) => !c.isEntryBundle).map((c) => c.css),
    ...keyframeRules,
    ...sheetChunks.filter((c) => c.isEntryBundle).map((c) => c.css),
  ];
  const kept: string[] = [];
  let len = 0;
  for (const chunk of prioritized) {
    if (len + chunk.length > maxBytes) continue;
    kept.push(chunk);
    len += chunk.length + 1;
  }
  return kept.join("\n");
}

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
  const { session, state, status, canShare, targets, receipts, outboundBlocked } = useSurfaceSession(
    plan,
    bridge.location
  );
  const [source, setSource] = useState(false);
  const [notice, setNotice] = useState("");
  const panelBodyRef = useRef<HTMLDivElement>(null);
  const latest = useRef(bridge);
  const active = useRef(false);
  useEffect(() => {
    latest.current = bridge;
  });
  useLayoutEffect(() => {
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
  const hasNumericControls = useMemo(
    () =>
      Object.values(plan.source.elements).some(
        (el) =>
          el.type === "Slider" || (el.type === "Input" && (el.props as { type?: unknown }).type === "number")
      ),
    [plan.source.elements]
  );
  const hasInteractiveControls = useMemo(
    () =>
      Object.keys(plan.source.state).length > 0 &&
      Object.values(plan.source.elements).some((el) =>
        ["Slider", "Switch", "Tabs", "Select", "Checklist", "Input", "LoomiTodo", "Button"].includes(el.type)
      ),
    [plan.source.elements, plan.source.state]
  );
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
    delivery: session,
    targets: canShare ? (targets ?? bridge.targets) : undefined,
    receipts: canShare ? (receipts ?? bridge.receipts) : undefined,
    outboundBlocked,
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
    sendMail:
      canShare && bridge.location
        ? async (input) => {
            if (!(await allow())) return { ok: false, error: t("ms.surface.actionExpired") };
            return session.sendSurfaceMail(input);
          }
        : bridge.sendMail,
    createCalendarEvent:
      canShare && bridge.location
        ? async (input) => {
            if (!(await allow())) return { ok: false, error: t("ms.surface.actionExpired") };
            return session.createSurfaceCalendarEvent(input);
          }
        : bridge.createCalendarEvent,
  };
  const statusTagCls = status === "failed" ? styles.tagWarn : changed ? styles.tagSuccess : styles.tagAccent;
  const statusTagText =
    status === "failed"
      ? t("ms.surface.sessionOnly")
      : changed
        ? t("ms.surface.paramsAdjusted")
        : t("ms.surface.panelTitle");
  const footStatusText =
    status === "failed"
      ? t("ms.surface.syncFailedSessionOnly")
      : status === "pending"
        ? t("ms.surface.saving")
        : notice ||
          (changed && bridge.location
            ? t("ms.surface.paramsSavedLocally")
            : hasNumericControls
              ? t("ms.surface.localCompute")
              : "");
  const showFootStatus = Boolean(completed || footStatusText);
  const showFootAsk = Boolean(ask && !source);
  const showFooter = showFootStatus || showFootAsk;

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
    const collectedCss = collectSurfaceExportCss(
      [styles.panel, styles.panelBody],
      clone,
      document.styleSheets
    );
    const themeAttr = rootEl.dataset.theme === "dark" ? "dark" : "light";
    const safeTitle = displayTitle.replace(/[<>&"]/g, (ch) =>
      ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === "&" ? "&amp;" : "&quot;"
    );
    const safeCss = collectedCss.replace(/<\/style>/gi, "<\\/style>");
    const toneAttr = rootTone ? ` data-tone="${rootTone}"` : "";
    const snapshotHtml = `<!doctype html><html data-theme="${themeAttr}"><head><meta charset="utf-8"><title>${safeTitle}</title><style>${CANONICAL_EXPORT_LAYER_ORDER}\n@layer base{*,*::before,*::after{box-sizing:border-box}}\n:root{${tokenDecls.join("")}}\n${safeCss}\nbody{margin:24px;background:var(--vl-bg);color:var(--vl-ink);font-family:system-ui,-apple-system,sans-serif;line-height:1.55;font-size:14px}h1.vl-export-title{font-size:18px;font-weight:600;margin:0 0 12px;color:var(--vl-ink)}</style></head><body><h1 class="vl-export-title">${safeTitle}</h1><section class="${styles.panel}" data-veloom-surface="ui"${toneAttr} data-embedded="true"><div class="${styles.panelBody}">${clone.innerHTML}</div></section></body></html>`;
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
          {hasNumericControls ? (
            <SlidersHorizontal size={15} strokeWidth={1.75} />
          ) : (
            <Sparkles size={15} strokeWidth={1.75} />
          )}
        </span>
        <div className={styles.headMain}>
          <span className={styles.headTitle}>{displayTitle}</span>
          <div className={styles.metaRow}>
            {rootCard?.badge && status !== "failed" && !changed ? (
              <span className={`${styles.tag} ${statusTagCls}`}>
                <span className={styles.statusDot} />
                {rootCard.badge}
              </span>
            ) : (
              <>
                <span className={`${styles.tag} ${statusTagCls}`}>
                  <span className={styles.statusDot} />
                  {statusTagText}
                </span>
                {rootCard?.badge && <span className={styles.tag}>{rootCard.badge}</span>}
              </>
            )}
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
          {hasInteractiveControls && (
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
          )}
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
      {showFooter && (
        <footer className={`${styles.foot}${!showFootStatus ? ` ${styles.footCompact}` : ""}`}>
          {showFootStatus && (
            <div className={styles.footLeft}>
              <small role="status" className={styles.footHint}>
                {completed && t("ms.surface.jsonBracesFixedPrefix")}
                {footStatusText}
              </small>
            </div>
          )}
          {showFootAsk && (
            <div className={styles.footRight}>
              <button
                type="button"
                className={`${styles.footBtn} ${changed ? styles.footBtnAccent : styles.footBtnSoft}`}
                onClick={() => void ask?.(t("ms.surface.askContinueAnalysis"))}
              >
                <MessageSquarePlus size={13} strokeWidth={1.75} />
                {t("ms.surface.quoteToDraft")}
              </button>
            </div>
          )}
        </footer>
      )}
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
