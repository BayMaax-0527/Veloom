import { Check, ChevronDown, ChevronRight, Copy, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { MAX_RENDERED_JSON_NODES } from "./CodeFileEditorGuards.js";

interface JsonNodeProps {
  name?: string;
  value: unknown;
  path: string;
  depth: number;
  filter: string;
  defaultOpenDepth: number;
  copiedPath: string | null;
  allowedPaths: ReadonlySet<string> | null;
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

function buildChildPath(parentPath: string, key: string, isArr: boolean): string {
  if (isArr) return `${parentPath}[${key}]`;
  return /^[a-zA-Z_$][\w$]*$/.test(key) ? `${parentPath}.${key}` : `${parentPath}[${JSON.stringify(key)}]`;
}

/**
 * Pure, deterministic pre-pass computing the allowed visible node paths up to
 * `maxNodes` so React never mutates counters during render and toggling nodes
 * never causes rendered elements to disappear.
 */
export function computeBoundedJsonPaths(
  root: unknown,
  filter: string,
  maxNodes = MAX_RENDERED_JSON_NODES
): { allowedPaths: Set<string>; truncated: boolean } {
  const allowedPaths = new Set<string>();
  let truncated = false;
  const walk = (name: string | undefined, value: unknown, path: string): void => {
    if (allowedPaths.size >= maxNodes) {
      truncated = true;
      return;
    }
    if (filter && !matchesJsonFilter(name, value, filter)) return;
    allowedPaths.add(path);
    if (value === null || typeof value !== "object") return;
    const isArr = Array.isArray(value);
    const entries = isArr
      ? (value as unknown[]).map((v, i) => [String(i), v] as const)
      : Object.entries(value as Record<string, unknown>);
    for (const [k, v] of entries) {
      if (allowedPaths.size >= maxNodes) {
        truncated = true;
        return;
      }
      walk(k, v, buildChildPath(path, k, isArr));
    }
  };
  walk(undefined, root, "$");
  return { allowedPaths, truncated };
}

export function JsonTreeNode({
  name,
  value,
  path,
  depth,
  filter,
  defaultOpenDepth,
  copiedPath,
  allowedPaths,
  onCopyPath,
}: JsonNodeProps) {
  const { t } = useT();
  const isObj = value !== null && typeof value === "object";
  const isArr = Array.isArray(value);
  const [open, setOpen] = useState(depth < defaultOpenDepth);

  useEffect(() => {
    if (filter) setOpen(true);
    else setOpen(depth < defaultOpenDepth);
  }, [filter, depth, defaultOpenDepth]);

  if (allowedPaths && !allowedPaths.has(path)) return null;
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
          title={t("sf.json.copyPath", { path })}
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
    <div>
      <div className="vl-json-row" style={{ paddingInlineStart: depth * 16 + 8 }}>
        <button
          type="button"
          className="vl-json-toggle"
          title={open ? t("sf.json.collapseNode") : t("sf.json.expandNode")}
          aria-label={open ? t("sf.json.collapseNode") : t("sf.json.expandNode")}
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
          title={t("sf.json.copyPath", { path })}
          onClick={() => onCopyPath(path)}
        >
          {copiedPath === path ? <Check size={11} /> : <Copy size={11} />}
        </button>
      </div>
      {open &&
        entries.map(([k, v]) => {
          const childPath = buildChildPath(path, k, isArr);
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
              allowedPaths={allowedPaths}
              onCopyPath={onCopyPath}
            />
          );
        })}
    </div>
  );
}

export type ParsedJsonState = { ok: true; data: unknown } | { ok: false; error: string };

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
  const { t } = useT();
  const normalizedFilter = jsonFilter.trim().toLowerCase();
  const bounded = useMemo(() => {
    if (!parsedJson || !parsedJson.ok) return null;
    return computeBoundedJsonPaths(parsedJson.data, normalizedFilter, MAX_RENDERED_JSON_NODES);
  }, [parsedJson, normalizedFilter]);

  return (
    <div className="vl-json-tree-wrap">
      <div className="vl-json-tree-bar">
        <div className="vl-capsule-search vl-json-search">
          <Search size={12} className="vl-capsule-search-icon" />
          <input
            value={jsonFilter}
            onChange={(e) => onJsonFilterChange(e.target.value)}
            placeholder={t("sf.json.filterPlaceholder")}
            aria-label={t("sf.json.filterAria")}
          />
          {jsonFilter && (
            <button
              type="button"
              className="vl-capsule-search-clear"
              onClick={() => onJsonFilterChange("")}
              title={t("sf.common.clear")}
              aria-label={t("sf.common.clear")}
            >
              <X size={12} />
            </button>
          )}
        </div>
        <button type="button" className="vl-capsule-pill vl-capsule-neutral" onClick={onToggleOpenDepth}>
          <span>{jsonOpenDepth >= 8 ? t("sf.json.collapseAll") : t("sf.json.expandAll")}</span>
        </button>
      </div>
      {parsedJson && !parsedJson.ok ? (
        <div className="vl-json-error" role="alert">
          <span>{t("sf.json.syntaxError", { error: parsedJson.error })}</span>
          <button type="button" className="btn-primary mm-tool-btn" onClick={onSwitchToSource}>
            {t("sf.json.switchToSourceFix")}
          </button>
        </div>
      ) : parsedJson && bounded ? (
        <div className="vl-json-tree-scroll">
          <JsonTreeNode
            value={parsedJson.data}
            path="$"
            depth={0}
            filter={normalizedFilter}
            defaultOpenDepth={jsonOpenDepth}
            copiedPath={copiedJsonPath}
            allowedPaths={bounded.allowedPaths}
            onCopyPath={onCopyPath}
          />
          {bounded.truncated && (
            <div className="vl-json-error" role="alert">
              <span>{t("sf.json.truncatedNotice", { max: MAX_RENDERED_JSON_NODES })}</span>
              <button type="button" className="btn-primary mm-tool-btn" onClick={onSwitchToSource}>
                {t("sf.json.switchToSourceFix")}
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
