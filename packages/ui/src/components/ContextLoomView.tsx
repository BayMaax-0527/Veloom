import React from "react";
import {
  ExternalLink,
  FolderOpen,
  Layers,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import type { LoomOverview, LoomProfile } from "../../../shared/src/types.js";
import { MarkdownEditor, type MarkdownEditorMode } from "./MarkdownEditor.js";

interface Props {
  enabled: boolean;
  activeProfile: LoomProfile | null;
  overview: LoomOverview | null;
  selectedRelPath: string;
  fileContent: string;
  editorMode: MarkdownEditorMode;
  onEnableLoom: () => Promise<void>;
  onPickDir: () => Promise<void>;
  onRefresh: () => Promise<void>;
  onSaveFile: (nextContent: string) => Promise<void>;
  onAskAiToTidyLoom: (prompt: string) => void;
}

export function ContextLoomView({
  enabled,
  activeProfile,
  overview,
  selectedRelPath,
  fileContent,
  editorMode,
  onEnableLoom,
  onPickDir,
  onRefresh,
  onSaveFile,
  onAskAiToTidyLoom,
}: Props) {
  if (!enabled) {
    return (
      <div className="ext-page">
        <div className="ext-container">
          <div className="empty-state" style={{ marginTop: 56, maxWidth: 520 }}>
            <span className="empty-badge">
              <Layers size={12} />
              <span>随包内置可选插件 · 当前未开启</span>
            </span>
            <h2>脉络：属于你自己的三层长期记忆</h2>
            <p>
              支持按领域新建多套独立脉络。每套脉络都在你指定的开放本地目录维护{" "}
              <strong>L3 总纲（SUMMARY.md）</strong>、<strong>L2 索引（INDEX.md）</strong> 与{" "}
              <strong>L1 专题（notes/*.md）</strong>，让各家引擎跨会话共享你的工作口径与长期判断。
            </p>
            <div className="plugin-path-pill" style={{ marginTop: 2 }}>
              当前脉络目录：{activeProfile?.dir || "~/Documents/VeloomLoom"}
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 6 }}>
              <button type="button" className="btn-primary" onClick={() => void onEnableLoom()}>
                <Layers size={14} />
                <span>开启脉络</span>
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={async () => {
                  await onPickDir();
                  await onEnableLoom();
                }}
              >
                <FolderOpen size={14} />
                <span>自选本地目录并开启</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const layerBadge =
    selectedRelPath === "SUMMARY.md"
      ? "L3 总纲"
      : selectedRelPath === "INDEX.md"
        ? "L2 索引"
        : "L1 专题";

  const loomName = activeProfile?.name || overview?.loomName || "默认脉络";
  const loomDir = overview?.dir || activeProfile?.dir || "";

  return (
    <div className="loom-page">
      <div className="loom-doc-header">
        <div className="loom-doc-header-left">
          <span className="pill-tag">{layerBadge}</span>
          <span className="loom-viewer-path">{selectedRelPath}</span>
          {loomDir && (
            <button
              type="button"
              className="loom-dir-chip"
              title={`在访达中打开：${loomDir}`}
              onClick={() => void window.veloom.loom.openInFinder(activeProfile?.id)}
            >
              <span>{loomDir}</span>
              <ExternalLink size={11} />
            </button>
          )}
        </div>

        <div className="loom-doc-header-actions">
          <button
            type="button"
            className="btn-ghost mm-tool-btn"
            title="更换当前脉络的本地存储目录"
            onClick={() => void onPickDir()}
          >
            <FolderOpen size={12} />
            <span>更换目录</span>
          </button>
          <button
            type="button"
            className="icon-btn-sm"
            title="刷新当前脉络"
            onClick={() => void onRefresh()}
          >
            <RefreshCw size={13} />
          </button>
          <button
            type="button"
            className="btn-primary mm-tool-btn"
            onClick={() =>
              onAskAiToTidyLoom(
                `请先调用 veloom_loom_read_summary 检查我当前脉络「${loomName}」的 L3 总纲（SUMMARY.md）和 L2 索引（INDEX.md），告诉我目前有哪些专题需要补充、合并或精简。`
              )
            }
          >
            <Sparkles size={12} />
            <span>AI 梳理脉络</span>
          </button>
        </div>
      </div>

      <MarkdownEditor
        key={`${activeProfile?.id ?? "default"}:${selectedRelPath}`}
        value={fileContent}
        documentTitle={`${loomName} - ${selectedRelPath}`}
        documentFilePath={loomDir ? `${loomDir.replace(/\/+$/, "")}/${selectedRelPath}` : undefined}
        projectRoot={loomDir || undefined}
        isMarkdown
        initialMode={editorMode}
        onSave={onSaveFile}
        onAskAiForSelection={(selected, instruction) => {
          const request = instruction
            ? `改写要求：${instruction}\n请按要求修订，并用 veloom_loom_* 工具归并更新：`
            : "请帮我精炼这段记录，并用 veloom_loom_* 工具归并更新：";
          onAskAiToTidyLoom(
            `针对脉络「${loomName}」中的 \`${selectedRelPath}\` 选中片段：\n> ${selected.slice(0, 400)}\n\n${request}`
          );
        }}
      />
    </div>
  );
}
