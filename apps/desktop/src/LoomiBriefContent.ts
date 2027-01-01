import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Nodes } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { separateCompactTables } from "@veloom/shared/CompactTables.js";
import {
  EVERCALC_COMPAT_FENCE_LANG,
  VELOOM_CHART_FENCE_LANG,
  parseVeloomChartBlock,
  type VeloomChartBlock,
} from "@veloom/shared/charts/ChartSchema.js";
import { prepareSurfaceChart } from "@veloom/shared/surface/SurfaceChart.js";
import {
  applySurfaceState,
  parseSurfaceReply,
  resolveWidget,
  shareableSurfaceState,
} from "@veloom/shared/surface/SurfaceProtocol.js";
import type { SurfaceOwner, SurfaceRequest, SurfaceRecord } from "@veloom/shared/surface/SurfaceStorage.js";
import { sanitizeExportText, type ResolvedBriefBundle } from "./LoomiBriefExportRender.js";
import { surfaceRecord } from "./SurfaceStorage.js";

type Content = Pick<ResolvedBriefBundle, "charts" | "events" | "replyDrafts" | "tables" | "artifacts"> & {
  versionTokens: string[];
  chartKeys?: Set<string>;
};
type Reply = Extract<SurfaceOwner, { kind: "loomi" }>;

// IDs may be randomly generated. Only identical presentation AND data may be
// shared between a prompt and a reply in a compilation.
function addChart(out: Content, id: string, block: VeloomChartBlock) {
  if (out.chartKeys) {
    const key = createHash("sha256")
      .update(JSON.stringify({ ...block, id: undefined }))
      .digest("hex");
    if (out.chartKeys.has(key)) return;
    out.chartKeys.add(key);
  }
  out.charts.push({ id, title: block.title, block });
}

// Export resolved visible fields only. In particular, never serialize the
// state object, interaction handlers, hidden tabs or a free-text input echo.
export type PanelReader = (request: SurfaceRequest) => SurfaceRecord;
function staticPanel(
  read: PanelReader,
  owner: SurfaceOwner,
  slot: number,
  code: string,
  out: Content,
  clean: (s: string) => string
) {
  const { plan } = parseSurfaceReply(code);
  const digest = createHash("sha256").update(JSON.stringify(plan.source)).digest("hex");
  const snapshot = read({ owner, slot, digest });
  const prefix = "panel:" + (owner.kind === "loomi" ? owner.turnId : owner.blockId) + ":" + slot;
  out.versionTokens.push(
    JSON.stringify([prefix, digest, snapshot.revision, snapshot.changes, snapshot.canShare])
  );
  const state = shareableSurfaceState(plan, applySurfaceState(plan, plan.source.state, snapshot.changes));
  const { root, elements } = plan.source;
  const lines = ["### 交互面板", snapshot.revision ? "面板快照（本地已保存）" : "面板快照（初始状态）"];
  const bullet = (...parts: unknown[]) =>
    lines.push("- " + parts.filter((part) => part != null && part !== "").join(" · "));
  function visit(key: string, inactiveTab = false) {
    const node = elements[key];
    const widget = resolveWidget(node, state);
    const children = node.children ?? [];
    const id = prefix + ":" + key;
    if (!widget) {
      if (node.type !== "Tabs") {
        for (const child of children) visit(child, inactiveTab);
      }
      return;
    }
    const value = "bind" in widget.props ? state[widget.props.bind.slice(1)] : undefined;
    switch (widget.type) {
      case "Stack":
      case "Grid":
        for (const child of children) visit(child, inactiveTab);
        break;
      case "Card": {
        const { title, subtitle, badge } = widget.props;
        if (title) {
          if (key === root) lines[0] = "### " + title;
          else lines.push("#### " + title);
        }
        if (subtitle || badge) bullet(subtitle, badge);
        for (const child of children) visit(child, inactiveTab);
        break;
      }
      case "Tabs": {
        const index = widget.props.items.findIndex((x) => x.id === value);
        const activeIdx = index >= 0 ? index : 0;
        widget.props.items.forEach((item, idx) => {
          const child = children[idx];
          if (!child) return;
          if (idx === activeIdx && !inactiveTab) {
            if (index >= 0) bullet("当前选项", item.label);
            else lines.push("#### " + item.label);
            visit(child, false);
          } else {
            const mark = lines.length;
            lines.push("#### " + item.label);
            visit(child, true);
            if (lines.length === mark + 1) lines.pop();
          }
        });
        break;
      }
      case "Text":
        bullet(widget.props.content);
        break;
      case "MetricRow":
        for (const item of widget.props.items) bullet(item.label, item.value, item.delta);
        break;
      case "Badge":
        bullet(widget.props.label);
        break;
      case "Steps":
        for (const step of widget.props.steps) bullet(step.title, step.status, step.detail);
        break;
      case "DiffView":
        bullet("调整前", widget.props.before);
        bullet("调整后", widget.props.after);
        break;
      case "Slider":
        if (!inactiveTab) bullet(widget.props.label, String(value) + (widget.props.unit ?? ""));
        break;
      case "Input":
        if (!inactiveTab && widget.props.type === "number") bullet(widget.props.label, value);
        break;
      case "Switch":
        if (!inactiveTab) bullet(widget.props.label, value ? "开" : "关");
        break;
      case "Select":
        if (!inactiveTab)
          bullet(widget.props.label, widget.props.options.find((x) => x.value === value)?.label);
        break;
      case "Checklist":
        for (const item of widget.props.items)
          bullet(
            Array.isArray(value) && value.includes(item.id) ? "已勾选" : "未勾选",
            item.label,
            item.meta
          );
        break;
      case "Button":
        break;
      case "Callout":
        bullet(widget.props.title, widget.props.body);
        break;
      case "VeloomChart": {
        if (inactiveTab) break;
        try {
          const chart = prepareSurfaceChart(widget.props);
          const safe = parseVeloomChartBlock(clean(JSON.stringify(chart)));
          if (safe) addChart(out, id, safe);
          else bullet("图表已省略");
        } catch {
          bullet("图表无法显示");
        }
        break;
      }
      case "LoomiDataTable": {
        const { title, columns, rows } = widget.props;
        out.tables.push({
          id,
          title: clean(title),
          headers: columns.map((c) => clean(c.label)),
          rows: rows.map((row) => columns.map((c) => clean(String(row[c.key] ?? "")))),
        });
        break;
      }
      case "LoomiTodo":
        bullet(value ? "本地已完成" : "本地未完成", widget.props.title, widget.props.body);
        break;
      case "LoomiEvent": {
        if (inactiveTab) break;
        const { title, time, body, location } = widget.props;
        out.events.push({
          id,
          title: "日程建议 · " + clean(title),
          startAt: clean(time),
          note: body && clean(body),
          location: location && clean(location),
        });
        break;
      }
      case "LoomiDraft":
        if (!inactiveTab) {
          out.replyDrafts.push({
            id,
            title: clean(widget.props.title),
            bodyText: clean(widget.props.body),
          });
        }
        break;
      case "LoomiConfirm":
        if (!inactiveTab) {
          bullet("待确认", widget.props.title, widget.props.body, ...widget.props.impacts);
        }
        break;
      case "LoomiArtifact":
        if (inactiveTab) break;
        out.artifacts.push({
          id,
          title: clean(widget.props.title),
          content: clean(widget.props.body),
          kind: "document",
        });
        break;
      case "LoomiMemory":
        bullet("记忆建议", widget.props.title, widget.props.body);
        break;
    }
  }
  visit(root);
  return lines.join("\n");
}

/** Use the same GFM block indices as MarkdownView, before redaction can alter
 * a fence or invalidate its digest. Only top-level assistant panels own state. */
export function extractBriefContent(
  db: DatabaseSync,
  raw: string,
  prefix: string,
  out: Content,
  owner?: Reply
) {
  if (!/(?:veloom-|evercalc-)/i.test(raw) || !/`{3}|~{3}/.test(raw)) return sanitizeExportText(raw);
  const markdown = separateCompactTables(raw);
  let redactedCount = 0;
  const clean = (text: string) => {
    const safe = sanitizeExportText(text);
    redactedCount += safe.redactedCount;
    return safe.text;
  };
  let blocks: Nodes[];
  try {
    blocks = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children;
  } catch {
    return { text: "[无法安全解析交互内容，已省略]", redactedCount };
  }
  let offset = 0;
  const parts: string[] = [];
  function visit(node: Nodes, slot?: number) {
    if ("children" in node) {
      for (const child of node.children) visit(child);
      return;
    }
    if (node.type !== "code" || !node.position) return;
    const lang = node.lang?.toLowerCase();
    const chart = lang === VELOOM_CHART_FENCE_LANG || lang === EVERCALC_COMPAT_FENCE_LANG;
    if (!chart && lang !== "veloom-app" && lang !== "veloom-ui") return;
    const { start, end } = node.position;
    const source = markdown.slice(start.offset, end.offset);
    const open = source.match(/^(?:`{3,}|~{3,})/)?.[0];
    const close = source.slice(source.lastIndexOf("\n") + 1).trim();
    const complete =
      open && end.line > start.line && close.length >= open.length && close === open[0].repeat(close.length);
    let replacement = "[已省略交互面板]";
    if (chart) {
      const block = complete ? parseVeloomChartBlock(clean(node.value)) : null;
      if (!block) return;
      addChart(out, prefix + ":chart:" + start.line, block);
      replacement = "";
    } else if (lang === "veloom-app") replacement = "[已省略离线应用]";
    else if (owner && slot !== undefined && complete) {
      try {
        replacement = staticPanel(
          (request) => surfaceRecord(db, request, "loomi"),
          owner,
          slot,
          node.value,
          out,
          clean
        );
      } catch {
        replacement = "[交互面板无法读取，已省略]";
      }
    }
    parts.push(markdown.slice(offset, start.offset), replacement);
    offset = end.offset!;
  }
  blocks.forEach(visit);
  parts.push(markdown.slice(offset));
  const text = clean(parts.join("")).trim();
  return { text, redactedCount };
}

// Resolve each timeline block independently. Markdown archives keep the original
// reply and its definition alongside the read-only snapshot. Word gets the
// snapshot in place of the fence. Nothing is appended to the chat transcript.
export function chatPanelExport(
  read: PanelReader,
  owner: Extract<SurfaceOwner, { kind: "chat" }>,
  raw: string
) {
  const snapshots: string[] = [];
  if (!/veloom-ui/i.test(raw)) return { text: raw, snapshots };
  const markdown = separateCompactTables(raw);
  let offset = 0;
  const parts: string[] = [];
  let blocks: ReturnType<typeof fromMarkdown>["children"];
  try {
    blocks = fromMarkdown(markdown, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }).children;
  } catch {
    return { text: raw, snapshots };
  }
  blocks.forEach((node, slot) => {
    if (node.type !== "code" || node.lang?.toLowerCase() !== "veloom-ui" || !node.position) return;
    const { start, end } = node.position;
    const source = markdown.slice(start.offset, end.offset);
    const open = source.match(/^(?:`{3,}|~{3,})/)?.[0];
    const close = source.slice(source.lastIndexOf("\n") + 1).trim();
    if (
      !open ||
      end.line <= start.line ||
      close.length < open.length ||
      close !== open[0].repeat(close.length)
    )
      return;
    const out: Content = {
      versionTokens: [],
      charts: [],
      tables: [],
      events: [],
      artifacts: [],
      replyDrafts: [],
    };
    try {
      const panel = staticPanel(read, owner, slot, node.value, out, (s) => sanitizeExportText(s).text);
      const lines = [
        panel,
        ...out.tables.flatMap((t) => [
          t.title,
          t.headers.join(" · "),
          ...t.rows.map((row) => row.join(" · ")),
        ]),
        ...out.charts.map((c) => "图表 · " + c.title),
        ...out.events.map((e) => [e.title, e.startAt, e.location, e.note].filter(Boolean).join(" · ")),
        ...out.artifacts.flatMap((a) => [a.title, a.content]),
        ...out.replyDrafts.flatMap((d) => [d.title, d.bodyText]),
      ];
      snapshots.push(sanitizeExportText(lines.join("\n")).text);
    } catch {
      snapshots.push("[交互面板快照无法读取]");
    }
    parts.push(markdown.slice(offset, start.offset), snapshots[snapshots.length - 1]);
    offset = end.offset!;
  });
  return { text: snapshots.length ? parts.join("") + markdown.slice(offset) : raw, snapshots };
}
