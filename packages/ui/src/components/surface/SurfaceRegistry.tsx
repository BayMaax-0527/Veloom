import {
  Children,
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { JSONUIProvider, Renderer, type ComponentRenderProps } from "@json-render/react";
import { diffLines } from "diff";
import {
  createWidgetResolver,
  formatSurfaceUnit,
  shareableSurfaceState,
  type SurfacePlan,
  type SurfaceState,
} from "@veloom/shared/surface/SurfaceProtocol.js";
import { AlertCircle, AlertTriangle, Check, CheckCircle2, ChevronRight, Info } from "lucide-react";
import { useT } from "../../app/UseLocale.js";
import { Badge } from "../../primitives/Badge.js";
import { Button } from "../../primitives/Button.js";
import { Input } from "../../primitives/Input.js";
import { Switch } from "../../primitives/Switch.js";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "../../primitives/Tabs.js";
import { SurfaceChart, SurfaceSuggestion } from "./SurfaceWidgets.js";
import type { SurfaceBridge } from "./SurfaceSession.js";
import shellStyles from "./Surface.module.css";
import styles from "./SurfacePrimitives.module.css";

interface Runtime {
  plan: SurfacePlan;
  state: SurfaceState;
  update: (patch?: SurfaceState) => void;
  ask?: (prompt: string) => void;
  bridge: SurfaceBridge;
  hoistRootCard?: boolean;
}
const Context = createContext<(Runtime & { publishable: SurfaceState }) | null>(null);

function NumberField({
  id,
  label,
  value,
  placeholder,
  change,
}: {
  id: string;
  label: string;
  value: number;
  placeholder?: string;
  change: (n: number) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<{ base: number; text: string } | null>(null);
  const display = draft && draft.base === value ? draft.text : String(value);
  useEffect(() => {
    setDraft((prev) => (prev && prev.base !== value ? null : prev));
    const el = inputRef.current;
    if (el && el.validity?.badInput && (!draft || draft.base !== value)) {
      el.value = String(value);
    }
  }, [value, draft]);
  return (
    <Input
      ref={inputRef}
      id={id}
      aria-label={label}
      type="number"
      step="any"
      size="sm"
      value={display}
      autoComplete="off"
      placeholder={placeholder}
      onBlur={() => {
        if (inputRef.current?.validity?.badInput) {
          inputRef.current.value = String(value);
        }
        setDraft(null);
      }}
      onChange={(event) => {
        const raw = event.target.value;
        if (raw === "" && event.target.validity?.badInput) return;
        if (raw.trim() === "") {
          setDraft({ base: value, text: "" });
          return;
        }
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
          setDraft({ base: parsed, text: raw });
          change(parsed);
        } else {
          setDraft({ base: value, text: raw });
        }
      }}
    />
  );
}

function Node({ element, children }: ComponentRenderProps<{ id: string }>) {
  const { t } = useT();
  const controlId = useId();
  const ctx = useContext(Context);
  const raw = ctx?.plan.source.elements[element.props.id];
  const resolve = useMemo(() => raw && createWidgetResolver(raw), [raw]);
  if (!ctx || !raw || !resolve) return null;
  const { state, update, ask, bridge, hoistRootCard, plan } = ctx;
  const widget = resolve(state, ctx.publishable);
  if (!widget)
    return (
      <div className={styles.stack}>
        <div className={shellStyles.errorInline} role="status">
          {t("ms.surface.widgetParamsError", { type: raw.type })}
        </div>
        {children}
      </div>
    );
  const field = "bind" in widget.props ? widget.props.bind.slice(1) : "";
  const value = state[field];
  const p = widget.props;
  const tone = "tone" in p ? p.tone : undefined;
  switch (widget.type) {
    case "Card": {
      const { title, subtitle, badge, collapsible } = widget.props;
      const isRoot = element.props.id === plan.tree.root;
      if (isRoot && hoistRootCard && !collapsible) {
        return <div className={styles.stack}>{children}</div>;
      }
      const heading = (
        <>
          {title && <strong className={styles.title}>{title}</strong>}
          {badge && <span className={shellStyles.tag}>{badge}</span>}
        </>
      );
      const body = (
        <>
          {subtitle && <span className={styles.hint}>{subtitle}</span>}
          {children}
        </>
      );
      return collapsible ? (
        <details data-tone={tone} className={styles.card} open>
          <summary className={styles.summary}>
            <span className={styles.summaryMain}>{heading}</span>
            <ChevronRight size={15} strokeWidth={1.75} className={styles.chevron} aria-hidden="true" />
          </summary>
          <div className={styles.cardBody}>{body}</div>
        </details>
      ) : (
        <div data-tone={tone} className={`${styles.card}${isRoot ? "" : ` ${styles.cardInset}`}`}>
          {(title || badge) && <div className={styles.row}>{heading}</div>}
          {body}
        </div>
      );
    }
    case "Grid":
      return (
        <div className={styles.grid} data-cols={widget.props.cols} data-gap={widget.props.gap}>
          {children}
        </div>
      );
    case "Stack":
      return (
        <div
          className={styles.stack}
          data-direction={widget.props.direction}
          data-wrap={widget.props.wrap}
          data-align={widget.props.align}
          data-gap={widget.props.gap}
        >
          {children}
        </div>
      );
    case "Text":
      return (
        <span data-tone={tone} data-variant={widget.props.variant} className={styles.body}>
          {String(widget.props.content)}
        </span>
      );
    case "MetricRow":
      return (
        <div className={styles.metrics} data-count={widget.props.items.length}>
          {widget.props.items.map((m, i) => (
            <div className={styles.metric} key={i}>
              <span>{m.label}</span>
              <strong data-tone={m.tone}>{String(m.value)}</strong>
              {m.delta !== undefined && <small data-tone={m.tone}>{String(m.delta)}</small>}
            </div>
          ))}
        </div>
      );
    case "Badge":
      return (
        <Badge tone={tone ?? "neutral"} size="md" data-tone={tone}>
          {widget.props.label}
        </Badge>
      );
    case "Callout": {
      const CalloutIcon =
        tone === "warn"
          ? AlertTriangle
          : tone === "danger"
            ? AlertCircle
            : tone === "success"
              ? CheckCircle2
              : Info;
      return (
        <div data-tone={tone} className={styles.callout}>
          <CalloutIcon size={14} strokeWidth={1.75} className={styles.calloutIcon} aria-hidden="true" />
          <div className={styles.calloutBody}>
            {widget.props.title && <strong className={styles.calloutTitle}>{widget.props.title}</strong>}
            <div>{widget.props.body}</div>
          </div>
        </div>
      );
    }
    case "Steps": {
      const { steps, activeBind } = widget.props;
      return (
        <ol className={styles.sublist}>
          {steps.map((s, i) => {
            const isCurrent = Boolean(activeBind && state[activeBind.slice(1)] === i);
            return (
              <li
                key={i}
                className={`${styles.subitem} ${styles.stepItem}`}
                aria-current={isCurrent ? "step" : undefined}
              >
                <span className={styles.stepNum} aria-hidden="true">
                  {i + 1}
                </span>
                <div className={styles.subMain}>
                  <div className={styles.subTitleRow}>
                    <strong className={styles.subTitle}>{s.title}</strong>
                    {s.status && (
                      <span className={`${shellStyles.tag} ${isCurrent ? shellStyles.tagAccent : ""}`}>
                        {isCurrent && <span className={shellStyles.statusDot} />}
                        {s.status}
                      </span>
                    )}
                  </div>
                  {s.detail && <div className={styles.stepDetail}>{s.detail}</div>}
                </div>
              </li>
            );
          })}
        </ol>
      );
    }
    case "DiffView": {
      const { before, after, mode } = widget.props;
      return (
        <div className={styles.diffBox} data-mode={mode}>
          {mode === "split" ? (
            <>
              <del className={styles.diffDel}>{before}</del>
              <ins className={styles.diffAdd}>{after}</ins>
            </>
          ) : (
            (diffLines(before, after, { maxEditLength: 500 })?.map((line, i) =>
              line.added ? (
                <ins key={i} className={styles.diffAdd}>
                  {line.value}
                </ins>
              ) : line.removed ? (
                <del key={i} className={styles.diffDel}>
                  {line.value}
                </del>
              ) : (
                <span key={i} className={styles.diffCtx}>
                  {line.value}
                </span>
              )
            ) ?? (
              <>
                <del className={styles.diffDel}>{before}</del>
                <ins className={styles.diffAdd}>{after}</ins>
              </>
            ))
          )}
        </div>
      );
    }
    case "Tabs": {
      const tabs = widget.props.items;
      const panels: ReactNode[] = Children.toArray(children);
      return (
        <Tabs value={String(value)} onValueChange={(v) => update({ [field]: v })} variant="compact">
          <TabsList aria-label={t("ms.surface.switchTabs")}>
            {tabs.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id}>
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {tabs.map((tab, i) => (
            <TabsContent key={tab.id} value={tab.id}>
              {panels[i]}
            </TabsContent>
          ))}
        </Tabs>
      );
    }
    case "Slider": {
      const { label, min, max, step, unit } = widget.props;
      const num = Number(value);
      const pct = max > min ? Math.max(0, Math.min(100, ((num - min) / (max - min)) * 100)) : 0;
      return (
        <label className={styles.control} style={{ "--vl-range-pct": `${pct}%` } as CSSProperties}>
          <span>
            {label}
            <b>{formatSurfaceUnit(value, unit)}</b>
          </span>
          <input
            aria-label={label}
            type="range"
            min={min}
            max={max}
            step={step}
            value={num}
            onChange={(e) => {
              const next = Number.isFinite(e.target.valueAsNumber)
                ? e.target.valueAsNumber
                : Number(e.target.value);
              if (Number.isFinite(next)) update({ [field]: next });
            }}
          />
        </label>
      );
    }
    case "Switch":
      return (
        <div className={styles.row}>
          <Switch
            id={controlId}
            size="sm"
            aria-label={widget.props.label}
            checked={value === true}
            onCheckedChange={(checked) => update({ [field]: checked })}
          />
          <label htmlFor={controlId} className={styles.switchLabel}>
            {widget.props.label}
          </label>
          {widget.props.description && <small>{widget.props.description}</small>}
        </div>
      );
    case "Select":
      return (
        <label className={styles.control}>
          {widget.props.label}
          <select value={String(value)} onChange={(e) => update({ [field]: e.target.value })}>
            {widget.props.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      );
    case "Input": {
      const { type, label, placeholder } = widget.props;
      return (
        <div className={styles.control}>
          <label htmlFor={controlId}>{label}</label>
          {type === "number" ? (
            <NumberField
              id={controlId}
              label={label}
              value={Number(value)}
              placeholder={placeholder}
              change={(n) => update({ [field]: n })}
            />
          ) : (
            <Input
              id={controlId}
              aria-label={label}
              type="text"
              size="sm"
              placeholder={placeholder}
              value={String(value)}
              autoComplete="off"
              maxLength={1000}
              onChange={(e) => update({ [field]: e.target.value })}
            />
          )}
          {type === "text" && <small>{t("ms.surface.volatileTextHint")}</small>}
        </div>
      );
    }
    case "Checklist": {
      const checked = Array.isArray(value) ? value : [];
      return (
        <div className={styles.sublist}>
          {widget.props.items.map((it) => {
            const isChecked = checked.includes(it.id);
            return (
              <label
                className={`${styles.subitem} ${styles.subitemCheck}${isChecked ? ` ${styles.subitemDone}` : ""}`}
                key={it.id}
              >
                <span className={styles.checkWrap}>
                  <input
                    type="checkbox"
                    className={styles.checkInput}
                    checked={isChecked}
                    onChange={(e) =>
                      update({
                        [field]: e.target.checked ? [...checked, it.id] : checked.filter((x) => x !== it.id),
                      })
                    }
                  />
                  <span className={styles.checkCircle} aria-hidden="true">
                    <Check size={11} strokeWidth={2.6} />
                  </span>
                </span>
                <span className={styles.subMain}>
                  <span className={styles.subTitle}>{it.label}</span>
                  {it.meta && <small className={styles.subMeta}>{it.meta}</small>}
                </span>
              </label>
            );
          })}
        </div>
      );
    }
    case "Button": {
      const { label, variant, onClick } = widget.props;
      if (onClick.type === "prefill" && !ask) return null;
      return (
        <Button
          size="sm"
          variant={variant === "soft" ? "secondary" : variant}
          onClick={() => {
            if (onClick.type === "reset") update();
            if (onClick.type === "setState") update({ [onClick.bind.slice(1)]: onClick.value });
            if (onClick.type === "prefill") ask?.(onClick.text);
          }}
        >
          {label}
          {onClick.type === "prefill" ? t("ms.surface.prefillBtnSuffix") : ""}
        </Button>
      );
    }
    case "VeloomChart":
      return <SurfaceChart data={widget.props} ask={ask} />;
    default:
      return (
        <SurfaceSuggestion
          elementId={element.props.id}
          node={widget}
          state={state}
          update={update}
          bridge={bridge}
          ask={ask}
        />
      );
  }
}

const registry = { SurfaceNode: Node };
export function SurfaceRegistry(props: Runtime) {
  return (
    <Context.Provider value={{ ...props, publishable: shareableSurfaceState(props.plan, props.state) }}>
      <JSONUIProvider registry={registry}>
        <Renderer registry={registry} spec={props.plan.tree} />
      </JSONUIProvider>
    </Context.Provider>
  );
}
