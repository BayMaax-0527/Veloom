import React, { useEffect, useState } from "react";
import { Check, ChevronDown, ChevronRight, Copy, Search, X } from "lucide-react";

interface JsonNodeProps {
  name?: string;
  value: unknown;
  path: string;
  depth: number;
  filter: string;
  defaultOpenDepth: number;
  copiedPath: string | null;
  onCopyPath: (path: string) => void;
}

function matchesJsonFilter(name: string | undefined, value: unknown, q: string): boolean {
  if (!q) return true;
  if (name && name.toLowerCase().includes(q)) return true;
  if (value === null || value === undefined) return String(value).toLowerCase().includes(q);
  if (typeof value !== "object") return String(value).toLowerCase().includes(q);
  if (Array.isArray(value)) return value.some((v, idx) => matchesJsonFilter(String(idx), v, q));
  return Object.entries(value as Record<string, unknown>).some(([k, v]) => matchesJsonFilter(k, v, q));
}

export function JsonTreeNode({
  name,
  value,
  path,
  depth,
  filter,
  defaultOpenDepth,
  copiedPath,
  onCopyPath,
}: JsonNodeProps) {
  const isObj = value !== null && typeof value === "object";
  const isArr = Array.isArray(value);
  const [open, setOpen] = useState(depth < defaultOpenDepth);

  useEffect(() => {
    if (filter) setOpen(true);
    else setOpen(depth < defaultOpenDepth);
  }, [filter, depth, defaultOpenDepth]);

  if (filter && !matchesJsonFilter(name, value, filter)) return null;

  if (!isObj) {
    const typeClass =
      value === null
        ? "is-null"
        : typeof value === "string"
          ? "is-string"
          : typeof value === "number"
            ? "is-number"
            : typeof value === "boolean"
              ? "is-bool"
              : "";
    const rendered = typeof value === "string" ? `"${value}"` : String(value);
    return (
      <div className="vl-json-row" style={{ paddingInlineStart: depth * 16 + 8 }}>
        <span className="vl-json-spacer" />
        {name !== undefined && (
          <>
            <span className="vl-json-key">{name}</span>
            <span className="vl-json-colon">:</span>
          </>
        )}
        <span className={`vl-json-val ${typeClass}`} title={rendered}>
          {rendered}
        </span>
        <button
          type="button"
          className="vl-json-copy-path"
          title={`复制路径 ${path}`}
          onClick={() => onCopyPath(path)}
        >
          {copiedPath === path ? <Check size={11} /> : <Copy size={11} />}
        </button>
      </div>
    );
  }

  const entries = isArr
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);
  const summary = isArr ? `Array(${entries.length})` : `{ ${entries.length} }`;

  return (
    <div className="vl-json-branch">
      <div className="vl-json-row" style={{ paddingInlineStart: depth * 16 + 8 }}>
        <button
          type="button"
          className="vl-json-toggle"
          title={open ? "折叠节点" : "展开节点"}
          aria-label={open ? "折叠节点" : "展开节点"}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        {name !== undefined && (
          <>
            <span className="vl-json-key">{name}</span>
            <span className="vl-json-colon">:</span>
          </>
        )}
        <span className="vl-json-meta">{summary}</span>
        <button
          type="button"
          className="vl-json-copy-path"
          title={`复制路径 ${path}`}
          onClick={() => onCopyPath(path)}
        >
          {copiedPath === path ? <Check size={11} /> : <Copy size={11} />}
        </button>
      </div>
      {open &&
        entries.map(([k, v]) => {
          const childPath = isArr
            ? `${path}[${k}]`
            : /^[a-zA-Z_$][\w$]*$/.test(k)
              ? `${path}.${k}`
              : `${path}[${JSON.stringify(k)}]`;
          return (
            <JsonTreeNode
              key={childPath}
              name={k}
              value={v}
              path={childPath}
              depth={depth + 1}
              filter={filter}
              defaultOpenDepth={defaultOpenDepth}
              copiedPath={copiedPath}
              onCopyPath={onCopyPath}
            />
          );
        })}
    </div>
  );
}

export type ParsedJsonState =
  | { ok: true; data: unknown }
  | { ok: false; error: string };

export interface CodeFileEditorJsonTreeProps {
  parsedJson: ParsedJsonState | null;
  jsonFilter: string;
  onJsonFilterChange: (next: string) => void;
  jsonOpenDepth: number;
  onToggleOpenDepth: () => void;
  copiedJsonPath: string | null;
  onCopyPath: (path: string) => void;
  onSwitchToSource: () => void;
}

export function CodeFileEditorJsonTree({
  parsedJson,
  jsonFilter,
  onJsonFilterChange,
  jsonOpenDepth,
  onToggleOpenDepth,
  copiedJsonPath,
  onCopyPath,
  onSwitchToSource,
}: CodeFileEditorJsonTreeProps) {
  return (
    <div className="vl-json-tree-wrap">
      <div className="vl-json-tree-bar">
        <div className="vl-capsule-search vl-json-search">
          <Search size={12} className="vl-capsule-search-icon" />
          <input
            value={jsonFilter}
            onChange={(e) => onJsonFilterChange(e.target.value)}
            placeholder="筛选键名或值…"
            aria-label="筛选 JSON 节点"
          />
          {jsonFilter && (
            <button
              type="button"
              className="vl-capsule-search-clear"
              onClick={() => onJsonFilterChange("")}
              title="清除"
              aria-label="清除"
            >
              <X size={12} />
            </button>
          )}
        </div>
        <button
          type="button"
          className="vl-capsule-pill vl-capsule-neutral"
          onClick={onToggleOpenDepth}
        >
          <span>{jsonOpenDepth >= 8 ? "全部折叠" : "全部展开"}</span>
        </button>
      </div>
      {parsedJson && !parsedJson.ok ? (
        <div className="vl-json-error">
          <span>JSON 语法错误：{parsedJson.error}</span>
          <button type="button" className="btn-primary mm-tool-btn" onClick={onSwitchToSource}>
            切换到源码修复
          </button>
        </div>
      ) : parsedJson ? (
        <div className="vl-json-tree-scroll">
          <JsonTreeNode
            value={parsedJson.data}
            path="$"
            depth={0}
            filter={jsonFilter.trim().toLowerCase()}
            defaultOpenDepth={jsonOpenDepth}
            copiedPath={copiedJsonPath}
            onCopyPath={onCopyPath}
          />
        </div>
      ) : null}
    </div>
  );
}
