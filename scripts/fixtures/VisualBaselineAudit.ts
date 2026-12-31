const CJK_RE = /[\u4e00-\u9fff]/;
const ALLOWED_EN_CJK_LABELS = new Set(["简体中文", "中文", "繁體中文"]);

export interface VisualAuditResult {
  viewportOverflowX: boolean;
  overflowViolations: string[];
  squishViolations: string[];
  residualCjkViolations: string[];
  missingProbes: string[];
  probes: Record<string, unknown>;
}

const DEFAULT_PROBES = [
  "[data-veloom-surface]",
  "[data-chart-type]",
  "aside [data-veloom-surface]",
  "[data-loomi-suggestion]",
  ".vl-window-chrome",
  ".vl-sidebar-nav-item",
  ".vl-welcome-card",
  ".vl-welcome-row-badge.tone-danger",
  ".vl-welcome-row-badge.tone-accent",
  ".composer-box",
  ".composer-send-circle",
  ".dp-subbar",
  ".dp-path",
  ".rp-send-ai-btn",
  ".md-code-block",
  ".vl-settings-panel",
  ".vl-settings-nav-cell",
  ".vl-settings-active-title",
  ".lc-proposal",
  ".cmdk-dialog",
  ".vl-floating-toast",
  '[data-testid="primitives-showcase"]',
  ".vl-onboarding-modal",
  "[data-question-id]",
  "[data-goal-status]",
  "#agent-input",
  '[role="listbox"] [role="option"]',
];

const STRICT_OVERFLOW_SELECTORS = [
  ".vl-settings-nav-label",
  ".vl-segmented-tab",
  ".vl-onboarding-step-pill",
  ".vl-onboarding-seg-tab",
  ".vl-onboarding-topbar",
  ".vl-onboarding-row-btn",
  ".vl-project-empty-btn",
];

const SQUISH_CHECK_SELECTORS = [
  ".vl-setting-label",
  ".vl-settings-row p",
  ".vl-settings-row > div:first-child",
  '[data-vl-primitive="setting-row"] > div:first-child',
  ".vl-dialog-title",
  ".vl-dialog-desc",
];

function isVisibleElement(el: HTMLElement): boolean {
  const cs = getComputedStyle(el);
  if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function scanResidualCjk(): string[] {
  const hits: string[] = [];
  const root = document.body;
  if (!root) return hits;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const raw = (node.textContent ?? "").trim();
    if (raw && CJK_RE.test(raw) && !ALLOWED_EN_CJK_LABELS.has(raw)) {
      const parent = node.parentElement;
      if (parent && isVisibleElement(parent) && !parent.closest("[data-i18n-allow-cjk]")) {
        hits.push(`text:${raw.slice(0, 32)}`);
        if (hits.length >= 25) return hits;
      }
    }
    node = walker.nextNode();
  }

  for (const el of root.querySelectorAll<HTMLElement>(
    "[aria-label], [placeholder], [title], [data-tooltip]"
  )) {
    if (!isVisibleElement(el) || el.closest("[data-i18n-allow-cjk]")) continue;
    for (const attr of ["aria-label", "placeholder", "title", "data-tooltip"]) {
      const val = (el.getAttribute(attr) ?? "").trim();
      if (val && CJK_RE.test(val) && !ALLOWED_EN_CJK_LABELS.has(val)) {
        hits.push(`${attr}:${val.slice(0, 32)}`);
        if (hits.length >= 25) return hits;
      }
    }
  }
  return hits;
}

export function auditRenderedScene(options: {
  requiredProbes: string[];
  checkResidualCjk: boolean;
}): VisualAuditResult {
  const measured: Record<string, unknown> = {};
  const overflowViolations: string[] = [];
  const squishViolations: string[] = [];

  for (const sel of DEFAULT_PROBES) {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) continue;
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const isIntentionalHorizontalScroll = cs.overflowX === "auto" || cs.overflowX === "scroll";
    const overflowX = !isIntentionalHorizontalScroll && el.scrollWidth > el.clientWidth + 2;
    if (overflowX) overflowViolations.push(`${sel} (scroll=${el.scrollWidth} > client=${el.clientWidth})`);
    measured[sel] = {
      width: Math.round(rect.width * 10) / 10,
      height: Math.round(rect.height * 10) / 10,
      right: Math.round(rect.right * 10) / 10,
      fontSize: cs.fontSize,
      fontWeight: cs.fontWeight,
      lineHeight: cs.lineHeight,
      borderRadius: cs.borderRadius,
      color: cs.color,
      backgroundColor: cs.backgroundColor,
      borderTopWidth: cs.borderTopWidth,
      overflowX,
    };
  }

  for (const sel of STRICT_OVERFLOW_SELECTORS) {
    document.querySelectorAll<HTMLElement>(sel).forEach((el, idx) => {
      if (!isVisibleElement(el)) return;
      if (el.scrollWidth > el.clientWidth + 2) {
        overflowViolations.push(`${sel}[${idx}] (scroll=${el.scrollWidth} > client=${el.clientWidth})`);
      }
    });
  }

  for (const sel of SQUISH_CHECK_SELECTORS) {
    document.querySelectorAll<HTMLElement>(sel).forEach((el, idx) => {
      if (!isVisibleElement(el)) return;
      const text = (el.textContent ?? "").replace(/\s+/g, "");
      if (text.length < 6) return;
      const rect = el.getBoundingClientRect();
      if (rect.width < 72 && rect.height > rect.width * 1.8) {
        squishViolations.push(
          `${sel}[${idx}] squished (${Math.round(rect.width)}x${Math.round(rect.height)}px: "${text.slice(0, 16)}")`
        );
      }
    });
  }

  document.querySelectorAll<HTMLElement>(".vl-settings-list").forEach((list, listIdx) => {
    if (!isVisibleElement(list)) return;
    const selects = Array.from(
      list.querySelectorAll<HTMLElement>(
        ".vl-settings-row > .vl-settings-select:not(.lc-domain), .vl-loomi-route-controls > .vl-settings-select:not(.lc-domain), .vl-settings-select-col > .vl-settings-select:not(.lc-domain)"
      )
    ).filter((el) => isVisibleElement(el));
    if (selects.length < 2) return;
    const refRect = selects[0]!.getBoundingClientRect();
    for (let i = 1; i < selects.length; i += 1) {
      const r = selects[i]!.getBoundingClientRect();
      if (Math.abs(r.right - refRect.right) > 2 || Math.abs(r.width - refRect.width) > 2) {
        overflowViolations.push(
          `.vl-settings-list[${listIdx}] select[${i}] misaligned (right=${Math.round(r.right)} vs ${Math.round(refRect.right)}, width=${Math.round(r.width)} vs ${Math.round(refRect.width)})`
        );
      }
    }
  });

  const onboardingModal = document.querySelector<HTMLElement>(".vl-onboarding-modal");
  if (onboardingModal) {
    const mRect = onboardingModal.getBoundingClientRect();
    onboardingModal
      .querySelectorAll<HTMLElement>(".vl-onboarding-topbar button, .vl-onboarding-topbar [role='tablist']")
      .forEach((el, idx) => {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && (r.right > mRect.right + 1 || r.left < mRect.left - 1)) {
          overflowViolations.push(
            `.vl-onboarding-topbar child[${idx}] clipped outside modal (${Math.round(r.right)} > ${Math.round(mRect.right)})`
          );
        }
      });
  }

  const missingProbes = options.requiredProbes.filter((sel) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) return true;
    const rect = el.getBoundingClientRect();
    return rect.width <= 0 || rect.height <= 0;
  });

  const residualCjkViolations = options.checkResidualCjk ? scanResidualCjk() : [];
  const viewportOverflowX = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;

  return {
    viewportOverflowX,
    overflowViolations,
    squishViolations,
    residualCjkViolations,
    missingProbes,
    probes: measured,
  };
}
