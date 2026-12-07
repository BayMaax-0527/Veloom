import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  CaseSensitive,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Loader2,
  Regex,
  Search,
  X,
} from "lucide-react";
import type { ProjectContentSearchResult, SearchLocation } from "../../../shared/src/Types.js";

interface RightSearchTabProps {
  projectRoot: string | null;
  active: boolean;
  onOpenFileAtLine: (filePath: string, line: number, location?: SearchLocation) => void;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onSendSearchToChat?: (prompt: string) => void;
}

export function RightSearchTab({
  projectRoot,
  active,
  onOpenFileAtLine,
  onRegisterSendAction,
  onSendSearchToChat,
}: RightSearchTabProps) {
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProjectContentSearchResult | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const inputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);

  const runSearch = useCallback(
    async (q: string) => {
      const trimmed = q.trim();
      if (!projectRoot || !trimmed) {
        setResult(null);
        setError(null);
        setLoading(false);
        return;
      }
      const seq = ++seqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await window.veloom.files.searchContent(projectRoot, trimmed, {
          caseSensitive,
          regex,
          maxMatches: 250,
        });
        if (seq === seqRef.current) setResult(res);
      } catch (err) {
        if (seq === seqRef.current) {
          setError(err instanceof Error ? err.message : String(err));
          setResult(null);
        }
      } finally {
        if (seq === seqRef.current) setLoading(false);
      }
    },
    [projectRoot, caseSensitive, regex]
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void runSearch(query);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [query, runSearch]);

  useEffect(() => {
    if (active) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [active]);

  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && onSendSearchToChat && result && result.totalMatches > 0) {
      onRegisterSendAction(() => {
        const lines: string[] = [
          `以下是项目内全文搜索「${result.query}」的命中结果（共 ${result.files.length} 个文件，${result.totalMatches} 处）：`,
        ];
        for (const group of result.files.slice(0, 15)) {
          lines.push(`\n- \`${group.relativePath}\``);
          for (const m of group.matches.slice(0, 6)) {
            lines.push(`  - L${m.line}: \`${m.text.trim().slice(0, 140)}\``);
          }
        }
        onSendSearchToChat(lines.join("\n"));
        return true;
      });
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, result, onRegisterSendAction, onSendSearchToChat]);

  return (
    <div className="dp-root vl-search-tab-root" style={{ display: active ? "flex" : "none" }}>
      <header className="rp-subtoolbar" role="toolbar" aria-label="全文搜索工具栏">
        <div className="vl-capsule-search rcat-search-capsule">
          {loading ? (
            <Loader2 size={13} className="spin vl-capsule-search-icon" />
          ) : (
            <Search size={13} className="vl-capsule-search-icon" />
          )}
          <input
            ref={inputRef}
            className="rcat-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void runSearch(query);
            }}
            placeholder="跨文件搜索代码或文档内容…"
            aria-label="跨文件全文搜索"
          />
          {query && (
            <button
              type="button"
              className="icon-btn-sm"
              title="清空搜索"
              onClick={() => {
                setQuery("");
                setResult(null);
              }}
            >
              <X size={12} />
            </button>
          )}
        </div>

        <div className="rp-subtoolbar-actions">
          <div className="vl-capsule-view" role="group" aria-label="搜索选项">
            <button
              type="button"
              className={`vl-capsule-view-btn${caseSensitive ? " is-active" : ""}`}
              aria-pressed={caseSensitive}
              title="区分大小写"
              aria-label="区分大小写"
              onClick={() => setCaseSensitive((v) => !v)}
            >
              <CaseSensitive size={13} />
            </button>
            <button
              type="button"
              className={`vl-capsule-view-btn${regex ? " is-active" : ""}`}
              aria-pressed={regex}
              title="正则表达式"
              aria-label="正则表达式"
              onClick={() => setRegex((v) => !v)}
            >
              <Regex size={13} />
            </button>
          </div>
        </div>
      </header>

      <div className="dp-body vl-search-body">
        {!projectRoot ? (
          <div className="dp-placeholder">请先选择一个项目空间。</div>
        ) : error ? (
          <div className="dp-placeholder">搜索失败：{error}</div>
        ) : !query.trim() ? (
          <div className="dp-placeholder">输入关键词，在项目内跨文件检索代码、配置与文档内容。</div>
        ) : loading && !result ? (
          <div className="dp-placeholder">正在检索项目内容…</div>
        ) : result && result.totalMatches === 0 ? (
          <div className="dp-placeholder">未找到包含「{result.query}」的内容。</div>
        ) : result ? (
          <div className="vl-search-scroll">
            <div className="vl-search-summary">
              找到 {result.totalMatches} 处匹配（{result.files.length} 个文件）
              {result.truncated ? " · 已截断前 250 处" : ""}
            </div>
            {result.files.map((group) => {
              const isCollapsed = Boolean(collapsed[group.filePath]);
              const base = group.relativePath.split("/").pop() || group.relativePath;
              const dir = group.relativePath.includes("/")
                ? group.relativePath.slice(0, group.relativePath.lastIndexOf("/"))
                : "";
              return (
                <div key={group.filePath} className="vl-search-group">
                  <button
                    type="button"
                    className="vl-search-file-head"
                    aria-expanded={!isCollapsed}
                    onClick={() => setCollapsed((prev) => ({ ...prev, [group.filePath]: !prev[group.filePath] }))}
                  >
                    {isCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                    <FileCode2 size={13} />
                    <span className="vl-search-file-name">{base}</span>
                    {dir && <span className="vl-search-file-dir">{dir}</span>}
                    <span className="vl-search-file-count">{group.matches.length}</span>
                  </button>
                  {!isCollapsed && (
                    <div className="vl-search-hits">
                      {group.matches.map((hit, idx) => {
                        const before = hit.text.slice(0, hit.matchStart);
                        const mid = hit.text.slice(hit.matchStart, hit.matchEnd);
                        const after = hit.text.slice(hit.matchEnd);
                        return (
                          <button
                            key={`${hit.line}:${hit.column}:${idx}`}
                            type="button"
                            className="vl-search-hit-row"
                            onClick={() => onOpenFileAtLine(group.filePath, hit.line, hit.location)}
                            title={`${group.relativePath}:${hit.line}`}
                          >
                            <span className="vl-search-ln">{hit.line}</span>
                            <span className="vl-search-snippet">
                              {before}
                              <mark className="rft-mark">{mid}</mark>
                              {after}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
