import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { CalendarDays, Check, Clipboard, FileText, ListTodo, NotebookPen, Table2 } from "lucide-react";
import type { Widget, SurfaceState } from "@veloom/shared/surface/SurfaceProtocol.js";
import { prepareVeloomChartBlock } from "@veloom/shared/ChartEngine.js";
import { Button } from "../../primitives/Button.js";
import { Input } from "../../primitives/Input.js";
import { VeloomChartCard } from "../charts/VeloomChartCard.js";
import { pushFloatingToast } from "../FloatingToast.js";
import type { SurfaceBridge } from "./SurfaceSession.js";
import styles from "./Surface.module.css";

type PropsFor<K extends Widget["type"]> = Extract<Widget, { type: K }>["props"];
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
      <div role="status" className={styles.error}>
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

function Copy({ text }: { text: string }) {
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
    <Button
      size="sm"
      variant="ghost"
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
      {done ? <Check size={14} strokeWidth={1.75} /> : <Clipboard size={14} strokeWidth={1.75} />}
      {done ? "已复制" : "复制"}
    </Button>
  );
}

function Table({ data }: { data: PropsFor<"LoomiDataTable"> }) {
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState({ key: "", direction: 1 });
  const indexedRows = useMemo(() => data.rows.map((row, idx) => ({ row, idx })), [data.rows]);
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
  return (
    <>
      <div className={styles.row}>
        <Input
          size="sm"
          aria-label="筛选行"
          placeholder="筛选行"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <Copy
          text={[
            data.columns.map((c) => c.label),
            ...visible.map(({ row }) => data.columns.map((c) => String(row[c.key] ?? ""))),
          ]
            .map((cols) => cols.join("\t"))
            .join("\n")}
        />
      </div>
      <div className={styles.table}>
        <table>
          <thead>
            <tr>
              {data.columns.map((c) => (
                <th
                  key={c.key}
                  aria-sort={
                    sort.key === c.key ? (sort.direction === 1 ? "ascending" : "descending") : "none"
                  }
                >
                  <button
                    type="button"
                    onClick={() =>
                      setSort({ key: c.key, direction: sort.key === c.key ? -sort.direction : 1 })
                    }
                  >
                    {c.label} {sort.key === c.key ? (sort.direction === 1 ? "↑" : "↓") : "↕"}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map(({ row, idx }) => (
              <tr key={idx}>
                {data.columns.map((c) => (
                  <td key={c.key}>{String(row[c.key] ?? "")}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {!visible.length && <span className={styles.emptyTable}>没有匹配的数据</span>}
      </div>
    </>
  );
}

function Promote({ title, bridge }: { title: string; bridge: SurfaceBridge }) {
  const [status, setStatus] = useState<"ready" | "choose" | "pending" | "done" | "failed">("ready");
  if (!bridge.promote) return null;
  if (status === "done") return <span role="status">已添加到 Loomi 待办</span>;
  if (status === "ready")
    return (
      <Button size="sm" onClick={() => setStatus("choose")}>
        转为 Loomi 待办
      </Button>
    );
  return (
    <div className={styles.row}>
      <span>{status === "failed" ? "添加失败，请重试" : "添加到"}</span>
      {(["work", "personal"] as const)
        .filter((domain) => !bridge.domain || bridge.domain === domain)
        .map((domain) => (
          <Button
            key={domain}
            size="sm"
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
          </Button>
        ))}
      <Button size="sm" variant="ghost" disabled={status === "pending"} onClick={() => setStatus("ready")}>
        取消
      </Button>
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
  const { title } = node.props;
  const Icon =
    node.type === "LoomiEvent"
      ? CalendarDays
      : node.type === "LoomiDataTable"
        ? Table2
        : node.type === "LoomiTodo"
          ? ListTodo
          : node.type === "LoomiMemory"
            ? NotebookPen
            : FileText;
  const field = node.type === "LoomiTodo" ? node.props.bind.slice(1) : "";
  return (
    <section className={styles.proposal} aria-label={title}>
      <div className={styles.row}>
        <Icon size={16} strokeWidth={1.75} />
        <strong>{title}</strong>
        <small>模拟建议</small>
      </div>
      {node.type === "LoomiDataTable" ? (
        <Table data={node.props} />
      ) : (
        <>
          {node.type === "LoomiEvent" && (
            <span>
              {node.props.time} {node.props.location}
            </span>
          )}
          {node.type === "LoomiTodo" && (
            <label className={styles.row}>
              <input
                type="checkbox"
                checked={state[field] === true}
                onChange={(e) => update({ [field]: e.target.checked })}
              />
              本地标记完成
            </label>
          )}
          {node.props.body && <div className={styles.body}>{node.props.body}</div>}
          {node.type === "LoomiMemory" && <small>模型提供的线索，未经核实 {node.props.source}</small>}
          {node.type === "LoomiConfirm" && (
            <>
              <small>仅供比较，未提交任何操作</small>
              {node.props.impacts.map((x, idx) => (
                <span key={`${idx}:${x}`}>{x}</span>
              ))}
            </>
          )}
          {(node.type === "LoomiDraft" || node.type === "LoomiArtifact") && <Copy text={node.props.body} />}
          {(node.type === "LoomiTodo" || node.type === "LoomiEvent") && (
            <Promote
              key={JSON.stringify([title, node.type === "LoomiEvent" && node.props.time])}
              title={node.type === "LoomiEvent" ? title + " · " + node.props.time : title}
              bridge={bridge}
            />
          )}
          {ask && (node.type === "LoomiDraft" || node.type === "LoomiConfirm") && (
            <Button size="sm" onClick={() => ask("请继续评估「" + title + "」")}>
              起草追问
            </Button>
          )}
        </>
      )}
    </section>
  );
}
