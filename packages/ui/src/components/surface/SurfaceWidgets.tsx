import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Calendar,
  Check,
  Clock3,
  Copy,
  FileSpreadsheet,
  FileText,
  Lightbulb,
  Mail,
  MapPin,
  ShieldCheck,
} from "lucide-react";
import type { Widget, SurfaceState } from "@veloom/shared/surface/SurfaceProtocol.js";
import { prepareVeloomChartBlock } from "@veloom/shared/ChartEngine.js";
import { Input } from "../../primitives/Input.js";
import { VeloomChartCard } from "../charts/VeloomChartCard.js";
import { pushFloatingToast } from "../FloatingToast.js";
import type { SurfaceBridge } from "./SurfaceSession.js";
import surfaceStyles from "./Surface.module.css";
import styles from "./SurfaceWidgets.module.css";

type PropsFor<K extends Widget["type"]> = Extract<Widget, { type: K }>["props"];

const NUMERIC_UNITS = ["%", "‰", "万元", "亿元", "美元", "万", "亿", "元", "$", "€", "¥"];

function isNumericCell(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "string") return false;
  let trimmed = value.trim();
  if (!trimmed) return false;
  for (const unit of NUMERIC_UNITS) {
    if (trimmed.endsWith(unit)) {
      trimmed = trimmed.slice(0, -unit.length).trim();
      break;
    }
  }
  return /^-?\d[\d,]*(?:\.\d+)?$/.test(trimmed);
}

function tableToMarkdown(
  columns: PropsFor<"LoomiDataTable">["columns"],
  rows: Array<Record<string, unknown>>,
  numericCols: Set<string>
): string {
  const esc = (raw: unknown) =>
    String(raw ?? "")
      .replaceAll("\\", "\\\\")
      .replaceAll("|", "\\|")
      .replace(/\r?\n/g, "<br>");
  const header = `| ${columns.map((c) => esc(c.label)).join(" | ")} |`;
  const sep = `| ${columns.map((c) => (numericCols.has(c.key) ? "---:" : "---")).join(" | ")} |`;
  const body = rows.map((row) => `| ${columns.map((c) => esc(row[c.key])).join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}

export function SurfaceChart({
  data,
  ask,
}: {
  data: PropsFor<"VeloomChart">;
  ask?: (message: string) => void;
}) {
  const deferred = useDeferredValue(data);
  const chart = useMemo(() => {
    try {
      const block =
        "block" in deferred
          ? deferred.block
          : "seriesExpr" in deferred
            ? {
                title: deferred.title,
                fields: [
                  { id: "year", name: "年份", type: "text" as const },
                  { id: "amount", name: deferred.yLabel ?? "数值", type: "number" as const },
                ],
                definition: {
                  type: deferred.chartType,
                  xField: "year",
                  yFields: [{ field: "amount", label: deferred.yLabel ?? "数值" }],
                },
                rows: deferred.seriesExpr,
              }
            : deferred;
      return prepareVeloomChartBlock(block);
    } catch {
      return null;
    }
  }, [deferred]);
  if (!chart)
    return (
      <div role="status" className={surfaceStyles.errorInline}>
        图表字段或数据不匹配，请检查数据行和坐标轴。
      </div>
    );
  return (
    <VeloomChartCard
      block={chart}
      flush
      onAskAiAboutHotspot={ask ? (hs) => ask("请分析所选数据项 " + hs.summaryText.slice(0, 120)) : undefined}
    />
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setDone(false);
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [text]);
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    []
  );
  return (
    <button
      type="button"
      className={styles.btn}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => {
            setDone(false);
            timerRef.current = null;
          }, 1800);
        } catch {
          pushFloatingToast("请手动复制所选内容", { tone: "error" });
        }
      }}
    >
      {done ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.75} />}
      {done ? "已复制" : "复制"}
    </button>
  );
}

function TableCard({ data }: { data: PropsFor<"LoomiDataTable"> }) {
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState({ key: "", direction: 1 });
  const indexedRows = useMemo(() => data.rows.map((row, idx) => ({ row, idx })), [data.rows]);
  const numericCols = useMemo(() => {
    const set = new Set<string>();
    for (const col of data.columns) {
      const nonEmpty = data.rows.filter(
        (r) => r[col.key] !== null && r[col.key] !== undefined && String(r[col.key]).trim() !== ""
      );
      if (nonEmpty.length > 0 && nonEmpty.every((r) => isNumericCell(r[col.key]))) set.add(col.key);
    }
    return set;
  }, [data.columns, data.rows]);
  const query = filter.trim().toLowerCase();
  const visible = indexedRows.filter(
    ({ row }) =>
      !query ||
      data.columns.some((c) =>
        String(row[c.key] ?? "")
          .toLowerCase()
          .includes(query)
      )
  );
  if (sort.key)
    visible.sort(
      (a, b) =>
        sort.direction *
        String(a.row[sort.key] ?? "").localeCompare(String(b.row[sort.key] ?? ""), "zh-CN", { numeric: true })
    );
  const copyPayload = tableToMarkdown(
    data.columns,
    visible.map(({ row }) => row),
    numericCols
  );
  return (
    <section className={styles.card} aria-label={data.title} data-loomi-suggestion="LoomiDataTable">
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneSheet}`} aria-hidden="true">
          <FileSpreadsheet size={15} strokeWidth={1.75} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>{data.title}</span>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${styles.tagSuccess}`}>
              数据表 · {data.columns.length} 列 × {data.rows.length} 行
            </span>
            <span>模拟建议</span>
          </div>
        </div>
      </div>
      <div className={styles.body}>
        <div className={styles.tableToolbar}>
          <div className={styles.tableSearch}>
            <Input
              size="sm"
              aria-label="筛选行"
              placeholder="筛选行"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          {query && (
            <span className={styles.footHint}>
              匹配 {visible.length}/{data.rows.length} 行
            </span>
          )}
        </div>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                {data.columns.map((c) => {
                  const isRight = numericCols.has(c.key);
                  return (
                    <th
                      key={c.key}
                      className={isRight ? styles.cellRight : undefined}
                      aria-sort={
                        sort.key === c.key ? (sort.direction === 1 ? "ascending" : "descending") : "none"
                      }
                    >
                      <button
                        type="button"
                        className={styles.sortHeading}
                        onClick={() =>
                          setSort({ key: c.key, direction: sort.key === c.key ? -sort.direction : 1 })
                        }
                      >
                        {c.label} {sort.key === c.key ? (sort.direction === 1 ? "↑" : "↓") : "↕"}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {visible.map(({ row, idx }) => (
                <tr key={idx}>
                  {data.columns.map((c) => (
                    <td key={c.key} className={numericCols.has(c.key) ? styles.cellRight : undefined}>
                      {String(row[c.key] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {!visible.length && <span className={styles.emptyTable}>没有匹配的数据</span>}
        </div>
      </div>
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          <CopyButton text={copyPayload} />
        </div>
        <div className={styles.footRight}>
          <span className={styles.footHint}>点击列头可排序</span>
        </div>
      </div>
    </section>
  );
}

function Promote({ title, bridge }: { title: string; bridge: SurfaceBridge }) {
  const [status, setStatus] = useState<"ready" | "choose" | "pending" | "done" | "failed">("ready");
  if (!bridge.promote) return null;
  if (status === "done")
    return (
      <span role="status" className={`${styles.tag} ${styles.tagSuccess}`}>
        <span className={styles.statusDot} />
        已添加到 Loomi 待办
      </span>
    );
  if (status === "ready")
    return (
      <button
        type="button"
        className={`${styles.btn} ${styles.btnAccent}`}
        onClick={() => setStatus("choose")}
      >
        转为 Loomi 待办
      </button>
    );
  return (
    <div className={styles.promoteGroup}>
      <span>{status === "failed" ? "添加失败，请重试" : "添加到"}</span>
      {(["work", "personal"] as const)
        .filter((domain) => !bridge.domain || bridge.domain === domain)
        .map((domain) => (
          <button
            key={domain}
            type="button"
            className={`${styles.btn} ${styles.btnSoft}`}
            disabled={status === "pending"}
            onClick={async () => {
              setStatus("pending");
              try {
                setStatus((await bridge.promote?.(title, domain)) ? "done" : "failed");
              } catch {
                setStatus("failed");
              }
            }}
          >
            {domain === "work" ? "工作" : "个人"}
          </button>
        ))}
      <button
        type="button"
        className={styles.btn}
        disabled={status === "pending"}
        onClick={() => setStatus("ready")}
      >
        取消
      </button>
    </div>
  );
}

export type Suggestion = Extract<Widget, { type: `Loomi${string}` }>;
export function SurfaceSuggestion({
  node,
  bridge,
  ask,
  state,
  update,
}: {
  node: Suggestion;
  bridge: SurfaceBridge;
  ask?: (text: string) => void;
  state: SurfaceState;
  update: (patch: SurfaceState) => void;
}) {
  const todoId = useId();
  if (node.type === "LoomiDataTable") return <TableCard data={node.props} />;

  const { title } = node.props;
  if (node.type === "LoomiTodo") {
    const field = node.props.bind.slice(1);
    const done = state[field] === true;
    return (
      <section
        className={`${styles.card}${done ? ` ${styles.cardDone}` : ""}`}
        aria-label={title}
        data-loomi-suggestion="LoomiTodo"
      >
        <div className={styles.head}>
          <span className={styles.checkWrap}>
            <input
              id={todoId}
              type="checkbox"
              className={styles.checkInput}
              aria-label={done ? `取消完成 ${title}` : `完成 ${title}`}
              checked={done}
              onChange={(e) => update({ [field]: e.target.checked })}
            />
            <span className={styles.checkCircle} aria-hidden="true">
              <Check size={12} strokeWidth={2.6} />
            </span>
          </span>
          <div className={styles.headMain}>
            <span className={styles.title}>{title}</span>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${done ? styles.tagSuccess : styles.tagAccent}`}>
                <span className={styles.statusDot} />
                {done ? "已完成" : "待办建议"}
              </span>
              <span>模拟建议</span>
            </div>
          </div>
        </div>
        {node.props.body && (
          <div className={`${styles.body} ${styles.bodyIndented}`}>
            <div className={styles.bodyText}>{node.props.body}</div>
          </div>
        )}
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            <label htmlFor={todoId} className={`${styles.btn} ${styles.btnSoft}`}>
              {done ? "取消本地完成" : "本地标记完成"}
            </label>
          </div>
          <div className={styles.footRight}>
            <Promote key={JSON.stringify([title, false])} title={title} bridge={bridge} />
          </div>
        </div>
      </section>
    );
  }

  if (node.type === "LoomiEvent") {
    return (
      <section className={styles.card} aria-label={title} data-loomi-suggestion="LoomiEvent">
        <div className={styles.head}>
          <span className={`${styles.icon} ${styles.toneEvent}`} aria-hidden="true">
            <Calendar size={15} strokeWidth={1.75} />
          </span>
          <div className={styles.headMain}>
            <span className={styles.title}>{title}</span>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${styles.tagWarn}`}>
                <span className={styles.statusDot} />
                日程建议
              </span>
              <span>模拟建议</span>
            </div>
          </div>
        </div>
        <div className={styles.body}>
          <div className={styles.calBox}>
            <div className={styles.calRow}>
              <Clock3 size={13} strokeWidth={1.75} />
              <span>{node.props.time}</span>
            </div>
            {node.props.location && (
              <div className={styles.calRow}>
                <MapPin size={13} strokeWidth={1.75} />
                <span>{node.props.location}</span>
              </div>
            )}
          </div>
          {node.props.body && <div className={styles.bodyText}>{node.props.body}</div>}
        </div>
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            <span className={styles.footHint}>日程仅作预览，不会自动写入日历</span>
          </div>
          <div className={styles.footRight}>
            <Promote
              key={JSON.stringify([title, node.props.time])}
              title={title + " · " + node.props.time}
              bridge={bridge}
            />
          </div>
        </div>
      </section>
    );
  }

  if (node.type === "LoomiConfirm") {
    return (
      <section
        className={`${styles.card} ${styles.cardHighRisk}`}
        aria-label={title}
        data-loomi-suggestion="LoomiConfirm"
      >
        <div className={styles.head}>
          <span className={`${styles.icon} ${styles.toneEvent}`} aria-hidden="true">
            <ShieldCheck size={15} strokeWidth={1.75} />
          </span>
          <div className={styles.headMain}>
            <span className={styles.title}>{title}</span>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${styles.tagWarn}`}>
                <span className={styles.statusDot} />
                待比较
              </span>
              <span>模拟建议</span>
            </div>
          </div>
        </div>
        <div className={styles.body}>
          {node.props.body && <div className={styles.bodyText}>{node.props.body}</div>}
          {node.props.impacts.length > 0 && (
            <ul className={styles.impactList}>
              {node.props.impacts.map((x, idx) => (
                <li key={`${idx}:${x}`} className={styles.impactItem}>
                  <span className={styles.impactIdx}>{idx + 1}.</span>
                  <span>{x}</span>
                </li>
              ))}
            </ul>
          )}
          <div className={styles.riskBar} role="note">
            <AlertTriangle size={13} strokeWidth={1.75} />
            <span>仅供比较，未提交任何操作</span>
          </div>
        </div>
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            <span className={styles.footHint}>确认前不会触发外部操作</span>
          </div>
          {ask && (
            <div className={styles.footRight}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnAccent}`}
                onClick={() => ask("请继续评估「" + title + "」")}
              >
                起草追问
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  if (node.type === "LoomiDraft") {
    return (
      <section className={styles.card} aria-label={title} data-loomi-suggestion="LoomiDraft">
        <div className={styles.head}>
          <span className={`${styles.icon} ${styles.toneComm}`} aria-hidden="true">
            <Mail size={15} strokeWidth={1.75} />
          </span>
          <div className={styles.headMain}>
            <span className={styles.title}>{title}</span>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${styles.tagAccent}`}>草稿建议</span>
              <span>模拟建议</span>
            </div>
          </div>
        </div>
        <div className={styles.body}>
          <div className={styles.mailExcerpt}>{node.props.body}</div>
        </div>
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            <CopyButton text={node.props.body} />
          </div>
          {ask && (
            <div className={styles.footRight}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnAccent}`}
                onClick={() => ask("请继续评估「" + title + "」")}
              >
                起草追问
              </button>
            </div>
          )}
        </div>
      </section>
    );
  }

  if (node.type === "LoomiMemory") {
    return (
      <section className={styles.card} aria-label={title} data-loomi-suggestion="LoomiMemory">
        <div className={styles.head}>
          <span className={`${styles.icon} ${styles.toneMemory}`} aria-hidden="true">
            <Lightbulb size={15} strokeWidth={1.75} />
          </span>
          <div className={styles.headMain}>
            <span className={styles.title}>{title}</span>
            <div className={styles.metaRow}>
              <span className={`${styles.tag} ${styles.tagTeal}`}>记忆线索</span>
              <span>未经核实</span>
            </div>
          </div>
        </div>
        <div className={styles.body}>
          <div className={styles.factRow}>
            <div className={styles.factText}>{node.props.body}</div>
            <div className={styles.factMeta}>
              <span>
                模型提供的线索，未经核实
                {node.props.source ? ` · ${node.props.source}` : ""}
              </span>
            </div>
          </div>
        </div>
        <div className={styles.foot}>
          <div className={styles.footLeft}>
            <span className={styles.footHint}>仅作参考线索，请以原件为准</span>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className={styles.card} aria-label={title} data-loomi-suggestion="LoomiArtifact">
      <div className={styles.head}>
        <span className={`${styles.icon} ${styles.toneDoc}`} aria-hidden="true">
          <FileText size={15} strokeWidth={1.75} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>{title}</span>
          <div className={styles.metaRow}>
            <span className={styles.tag}>内容摘要</span>
            <span>模拟建议</span>
          </div>
        </div>
      </div>
      <div className={styles.body}>
        <div className={styles.mailExcerpt}>{node.props.body}</div>
      </div>
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          <CopyButton text={node.props.body} />
        </div>
        <div className={styles.footRight}>
          <span className={styles.footHint}>模拟内容预览</span>
        </div>
      </div>
    </section>
  );
}
