import { t as translate } from "@veloom/shared/I18n.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { diffLines } from "diff";
import {
  ArrowLeft,
  Check,
  Columns2,
  ExternalLink,
  FileDiff,
  GitBranch,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Rows2,
} from "lucide-react";
import type {
  CanvasDraftRecord,
  GitDiffResult,
  GitFileChange,
  GitStatusResult,
} from "../../../shared/src/Types.js";
import { useT } from "../app/UseLocale.js";
import { confirmAction } from "./ConfirmDialog.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { useFloatingToast } from "./FloatingToast.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
import styles from "./RightChangesTab.module.css";

interface RightChangesTabProps {
  projectRoot: string | null;
  active: boolean;
  initialSubTab?: "git" | "drafts";
  subTabSeq?: number;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  drafts: CanvasDraftRecord[];
  onOpenFile: (filePath: string, line?: number) => void;
  onApplyDraft: (draft: CanvasDraftRecord) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onSendDiffToChat?: (prompt: string) => void;
}

interface DiffRow {
  kind: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  text: string;
}

interface SplitRow {
  left?: { line: number; text: string; kind: "context" | "del" };
  right?: { line: number; text: string; kind: "context" | "add" };
}

function buildDiffRows(oldContent: string, newContent: string): { unified: DiffRow[]; split: SplitRow[] } {
  const parts = diffLines(oldContent, newContent);
  const unified: DiffRow[] = [];
  const split: SplitRow[] = [];
  let oldLine = 1;
  let newLine = 1;

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const rawLines = part.value.split("\n");
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") rawLines.pop();

    if (!part.added && !part.removed) {
      for (const text of rawLines) {
        unified.push({ kind: "context", oldLine, newLine, text });
        split.push({
          left: { line: oldLine, text, kind: "context" },
          right: { line: newLine, text, kind: "context" },
        });
        oldLine += 1;
        newLine += 1;
      }
      continue;
    }

    if (part.removed && parts[i + 1]?.added) {
      const next = parts[i + 1];
      const nextLines = next.value.split("\n");
      if (nextLines.length > 0 && nextLines[nextLines.length - 1] === "") nextLines.pop();

      for (const text of rawLines) {
        unified.push({ kind: "del", oldLine, text });
        oldLine += 1;
      }
      const startNew = newLine;
      for (const text of nextLines) {
        unified.push({ kind: "add", newLine, text });
        newLine += 1;
      }

      const maxLen = Math.max(rawLines.length, nextLines.length);
      const startOld = oldLine - rawLines.length;
      for (let k = 0; k < maxLen; k += 1) {
        split.push({
          left: k < rawLines.length ? { line: startOld + k, text: rawLines[k], kind: "del" } : undefined,
          right: k < nextLines.length ? { line: startNew + k, text: nextLines[k], kind: "add" } : undefined,
        });
      }
      i += 1;
      continue;
    }

    if (part.removed) {
      for (const text of rawLines) {
        unified.push({ kind: "del", oldLine, text });
        split.push({ left: { line: oldLine, text, kind: "del" } });
        oldLine += 1;
      }
    } else if (part.added) {
      for (const text of rawLines) {
        unified.push({ kind: "add", newLine, text });
        split.push({ right: { line: newLine, text, kind: "add" } });
        newLine += 1;
      }
    }
  }

  return { unified, split };
}

interface ParsedPatchHunk {
  header: string;
  patch: string;
  rows: DiffRow[];
}

function parsePatchHunks(rawPatch: string): ParsedPatchHunk[] {
  if (!rawPatch || !rawPatch.includes("@@ ")) return [];
  const lines = rawPatch.split("\n");
  const fileHeader: string[] = [];
  const hunks: ParsedPatchHunk[] = [];
  let i = 0;
  while (i < lines.length && !lines[i]!.startsWith("@@ ")) {
    fileHeader.push(lines[i]!);
    i += 1;
  }
  while (i < lines.length) {
    const rawHeader = lines[i]!;
    const header = rawHeader.replace(/\r$/, "");
    if (!header.startsWith("@@ ")) {
      i += 1;
      continue;
    }
    const rangeMatch = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(header);
    let oldLine = rangeMatch ? Number(rangeMatch[1]) : 1;
    let newLine = rangeMatch ? Number(rangeMatch[2]) : 1;
    const bodyLines: string[] = [];
    const rows: DiffRow[] = [];
    i += 1;
    while (i < lines.length && !lines[i]!.startsWith("@@ ")) {
      const rawLine = lines[i]!;
      const line = rawLine.replace(/\r$/, "");
      if (rawLine === "" && i === lines.length - 1) {
        i += 1;
        break;
      }
      bodyLines.push(rawLine);
      if (line.startsWith("+")) {
        rows.push({ kind: "add", newLine, text: line.slice(1) });
        newLine += 1;
      } else if (line.startsWith("-")) {
        rows.push({ kind: "del", oldLine, text: line.slice(1) });
        oldLine += 1;
      } else if (line.startsWith("\\")) {
        // "\ No newline at end of file" — keep in patch body only
      } else {
        rows.push({ kind: "context", oldLine, newLine, text: line.startsWith(" ") ? line.slice(1) : line });
        oldLine += 1;
        newLine += 1;
      }
      i += 1;
    }
    hunks.push({
      header,
      patch: [...fileHeader, rawHeader, ...bodyLines].join("\n") + "\n",
      rows,
    });
  }
  return hunks;
}

function statusBadge(status: GitFileChange["status"]): { letter: string; cls: string; title: string } {
  switch (status) {
    case "added":
      return { letter: "A", cls: "is-added", title: translate("dr.git.added") };
    case "deleted":
      return { letter: "D", cls: "is-deleted", title: translate("dr.git.deleted") };
    case "renamed":
      return { letter: "R", cls: "is-renamed", title: translate("dr.git.renamed") };
    case "untracked":
      return { letter: "?", cls: "is-added", title: translate("dr.git.untracked") };
    default:
      return { letter: "M", cls: "is-modified", title: translate("dr.git.modified") };
  }
}

export function RightChangesTab({
  projectRoot,
  active,
  initialSubTab = "git",
  subTabSeq,
  fileChangedSignal,
  drafts,
  onOpenFile,
  onApplyDraft,
  onRejectDraft,
  onRegisterSendAction,
  onSendDiffToChat,
}: RightChangesTabProps) {
  const { t } = useT();
  const [subTab, setSubTab] = useState<"git" | "drafts">(initialSubTab);
  useEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab, subTabSeq]);
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<{ file: GitFileChange; staged: boolean } | null>(null);
  const [diffData, setDiffData] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffLayout, setDiffLayout] = useState<"unified" | "split">("unified");
  const [commitMessage, setCommitMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const statusSeqRef = useRef(0);
  const diffSeqRef = useRef(0);
  const toast = useFloatingToast();

  const flash = useCallback(
    (msg: string) => {
      toast.show(msg);
    },
    [toast]
  );

  const loadGitStatus = useCallback(async () => {
    const seq = ++statusSeqRef.current;
    if (!projectRoot) {
      setStatus(null);
      return;
    }
    setLoading(true);
    try {
      const res = await window.veloom.git.status(projectRoot);
      if (statusSeqRef.current !== seq) return;
      setStatus(res);
    } catch {
      if (statusSeqRef.current !== seq) return;
      setStatus({ isRepo: false, branch: null, ahead: 0, behind: 0, files: [] });
    } finally {
      if (statusSeqRef.current === seq) setLoading(false);
    }
  }, [projectRoot]);

  useEffect(() => {
    diffSeqRef.current += 1;
    setSelectedFile(null);
    setDiffData(null);
    setDiffLoading(false);
  }, [projectRoot]);

  useEffect(() => {
    if (active) void loadGitStatus();
  }, [active, loadGitStatus]);

  useEffect(() => {
    if (active && fileChangedSignal) {
      void loadGitStatus();
    }
  }, [active, fileChangedSignal?.seq, loadGitStatus]);

  const openDiff = useCallback(
    async (file: GitFileChange, staged: boolean) => {
      if (!projectRoot) return;
      const seq = ++diffSeqRef.current;
      setSelectedFile({ file, staged });
      setDiffLoading(true);
      try {
        const res = await window.veloom.git.diff(projectRoot, file.relativePath, staged);
        if (diffSeqRef.current !== seq) return;
        setDiffData(res);
      } catch (err) {
        if (diffSeqRef.current !== seq) return;
        flash(err instanceof Error ? err.message : t("dr.git.diffReadFailed"));
        setDiffData(null);
      } finally {
        if (diffSeqRef.current === seq) setDiffLoading(false);
      }
    },
    [projectRoot, flash, t]
  );

  // Register unified left-edge Send-to-AI action
  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && onSendDiffToChat && subTab === "git" && status?.isRepo) {
      if (selectedFile) {
        if (diffData && !diffData.isBinary) {
          onRegisterSendAction(() => {
            const snippet = (diffData.patch || "").slice(0, 6000);
            onSendDiffToChat(
              t("dr.git.promptFileDiff", {
                path: selectedFile.file.relativePath,
                scope: selectedFile.staged ? t("dr.git.staged") : t("dr.field.workspace"),
                snippet,
              })
            );
            return true;
          });
        } else {
          onRegisterSendAction(null);
        }
      } else if (status.files.length > 0) {
        onRegisterSendAction(() => {
          const summary = status.files
            .slice(0, 40)
            .map(
              (f) =>
                `- [${statusBadge(f.status).letter}] \`${f.relativePath}\` (+${f.additions} / -${f.deletions})`
            )
            .join("\n");
          onSendDiffToChat(
            t("dr.git.promptSummary", {
              branch: status.branch ?? "HEAD",
              count: status.files.length,
              summary,
            })
          );
          return true;
        });
      } else {
        onRegisterSendAction(null);
      }
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, subTab, status, selectedFile, diffData, onRegisterSendAction, onSendDiffToChat, t]);

  const stagedFiles = useMemo(() => (status?.files ?? []).filter((f) => f.staged), [status]);
  const unstagedFiles = useMemo(() => (status?.files ?? []).filter((f) => f.unstaged), [status]);

  const parsedDiff = useMemo(() => {
    if (!diffData || diffData.isBinary) return null;
    return buildDiffRows(diffData.oldContent, diffData.newContent);
  }, [diffData]);

  const patchHunks = useMemo(() => {
    if (!diffData || diffData.isBinary || diffData.isUntracked) return [];
    return parsePatchHunks(diffData.patch || "");
  }, [diffData]);

  const handleCommit = async (stageAll: boolean) => {
    if (!projectRoot || committing) return;
    const msg = commitMessage.trim();
    if (!msg) return;
    setCommitting(true);
    try {
      const res = await window.veloom.git.commit(projectRoot, msg, stageAll);
      if (res.ok) {
        setCommitMessage("");
        flash(t("dr.git.commitSuccess", { hash: res.commitHash ?? "HEAD" }));
        await loadGitStatus();
      } else {
        flash(res.error || t("dr.git.commitFailed"));
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : t("dr.git.commitFailed"));
    } finally {
      setCommitting(false);
    }
  };

  const handleApplyHunk = async (hunkPatch: string, mode: "stage" | "unstage" | "discard") => {
    if (!projectRoot || !selectedFile) return;
    if (mode === "discard") {
      const confirmed = await confirmAction({
        title: t("dr.git.discardHunk"),
        description: selectedFile.file.relativePath,
        confirmLabel: t("dr.git.discardHunk"),
        tone: "danger",
      });
      if (!confirmed) return;
    }
    try {
      const res = await window.veloom.git.applyHunk(projectRoot, hunkPatch, mode);
      if (!res.ok) {
        flash(res.error || t("dr.git.hunkFailed"));
        return;
      }
      flash(t("dr.git.hunkApplied"));
      await loadGitStatus();
      const refreshed = await window.veloom.git.diff(
        projectRoot,
        selectedFile.file.relativePath,
        selectedFile.staged
      );
      if (!refreshed.patch.includes("@@ ")) {
        setSelectedFile(null);
        setDiffData(null);
      } else {
        setDiffData(refreshed);
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : t("dr.git.hunkFailed"));
    }
  };

  const handleStage = async (file: GitFileChange) => {
    if (!projectRoot) return;
    try {
      await window.veloom.git.stage(projectRoot, file.relativePath);
      await loadGitStatus();
      if (selectedFile?.file.relativePath === file.relativePath) {
        setSelectedFile(null);
        setDiffData(null);
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : t("dr.git.stageFailed"));
    }
  };

  const handleUnstage = async (file: GitFileChange) => {
    if (!projectRoot) return;
    try {
      await window.veloom.git.unstage(projectRoot, file.relativePath);
      await loadGitStatus();
      if (selectedFile?.file.relativePath === file.relativePath) {
        setSelectedFile(null);
        setDiffData(null);
      }
    } catch (err) {
      flash(err instanceof Error ? err.message : t("dr.git.unstageFailed"));
    }
  };

  const handleDiscard = async (file: GitFileChange) => {
    if (!projectRoot) return;
    const confirmed = await confirmAction({
      title: t("dr.git.discardTitle", { path: file.relativePath }),
      description:
        file.status === "untracked" ? t("dr.git.discardUntrackedDesc") : t("dr.git.discardTrackedDesc"),
      confirmLabel: file.status === "untracked" ? t("dr.git.moveToTrash") : t("dr.git.confirmDiscard"),
      tone: "danger",
    });
    if (!confirmed) return;
    try {
      await window.veloom.git.discard(projectRoot, file.relativePath, file.status === "untracked");
      await loadGitStatus();
      if (selectedFile?.file.relativePath === file.relativePath) {
        setSelectedFile(null);
        setDiffData(null);
      }
      flash(t("dr.git.discarded", { path: file.relativePath }));
    } catch (err) {
      flash(err instanceof Error ? err.message : t("dr.git.discardFailed"));
    }
  };

  const toolbarItems: ToolbarActionItem[] = selectedFile
    ? [
        {
          id: "diff-layout",
          label: diffLayout === "unified" ? t("dr.git.splitDiff") : t("dr.git.unifiedDiff"),
          icon: diffLayout === "unified" ? <Columns2 size={13} /> : <Rows2 size={13} />,
          priority: 10,
          onSelect: () => setDiffLayout((m) => (m === "unified" ? "split" : "unified")),
        },
        {
          id: "open-file",
          label: t("dr.git.openSourceFile"),
          icon: <ExternalLink size={13} />,
          priority: 20,
          onSelect: () => onOpenFile(selectedFile.file.path),
        },
        selectedFile.staged
          ? {
              id: "unstage",
              label: t("dr.git.unstage"),
              icon: <Minus size={13} />,
              menuOnly: true,
              onSelect: () => void handleUnstage(selectedFile.file),
            }
          : {
              id: "stage",
              label: t("dr.git.stage"),
              icon: <Plus size={13} />,
              menuOnly: true,
              onSelect: () => void handleStage(selectedFile.file),
            },
      ]
    : [
        ...(subTab === "git" && status?.isRepo && status.branch
          ? [
              {
                id: "branch",
                label: t("dr.git.currentBranch", { branch: status.branch }),
                icon: <GitBranch size={12} />,
                priority: 20,
                control: (
                  <span
                    className="vl-capsule-pill vl-capsule-neutral vl-git-branch-pill"
                    title={t("dr.git.currentBranch", { branch: status.branch })}
                  >
                    <GitBranch size={12} />
                    <span>{status.branch}</span>
                  </span>
                ),
                onSelect: () => {
                  if (status.branch) {
                    void navigator.clipboard?.writeText(status.branch).catch(() => {});
                    flash(t("dr.git.branchCopied", { branch: status.branch }));
                  }
                },
              } satisfies ToolbarActionItem,
            ]
          : []),
        {
          id: "refresh",
          label: t("dr.git.refreshStatus"),
          icon: <RefreshCw size={13} className={loading ? "spin" : undefined} />,
          priority: 10,
          onSelect: () => void loadGitStatus(),
        },
      ];

  return (
    <div className="dp-root vl-changes-root" style={{ display: active ? "flex" : "none" }}>
      <header className="rp-subtoolbar" role="toolbar" aria-label={t("dr.git.toolbarAria")}>
        {selectedFile ? (
          <div className="editor-header-start">
            <button
              type="button"
              className="vl-capsule-pill vl-capsule-neutral vl-capsule-icon"
              title={t("dr.git.backToList")}
              aria-label={t("dr.git.backToList")}
              onClick={() => {
                setSelectedFile(null);
                setDiffData(null);
              }}
            >
              <ArrowLeft size={14} />
            </button>
            <span
              className="vl-capsule-pill vl-capsule-identity editor-identity"
              title={selectedFile.file.relativePath}
            >
              <FileDiff size={13} />
              <strong>{selectedFile.file.relativePath.split("/").pop()}</strong>
              <span className="vl-capsule-count">
                {selectedFile.staged ? t("dr.git.staged") : t("dr.field.workspace")}
              </span>
            </span>
          </div>
        ) : (
          <ViewFilterStrip
            ariaLabel={t("dr.git.viewSwitchAria")}
            items={[
              {
                id: "git",
                label: t("dr.git.tabGit"),
                count: status?.isRepo && status.files.length > 0 ? status.files.length : undefined,
                active: subTab === "git",
                onSelect: () => setSubTab("git"),
              },
              {
                id: "drafts",
                label: t("dr.git.tabDrafts"),
                count: drafts.length > 0 ? drafts.length : undefined,
                active: subTab === "drafts",
                onSelect: () => setSubTab("drafts"),
              },
            ]}
          />
        )}

        <div className="rp-subtoolbar-actions">
          <ResponsiveToolbarActions items={toolbarItems} menuLabel={t("dr.git.moreActions")} />
        </div>
      </header>

      <div className="dp-body vl-changes-body">
        {subTab === "drafts" ? (
          drafts.length === 0 ? (
            <div className="dp-placeholder">{t("dr.git.noDrafts")}</div>
          ) : (
            <div className="vl-changes-scroll">
              {drafts.map((draft) => {
                const rawPath = draft.filePath?.replace(/\\/g, "/") ?? "";
                const cleanRoot = projectRoot?.replace(/\\/g, "/").replace(/\/+$/, "") ?? "";
                const rootPrefix = cleanRoot ? `${cleanRoot}/` : "";
                const friendlyPath =
                  rawPath && rootPrefix && rawPath.startsWith(rootPrefix)
                    ? rawPath.slice(rootPrefix.length).replace(/^\/+/, "") ||
                      rawPath.split("/").pop() ||
                      draft.targetId
                    : rawPath
                      ? rawPath.split("/").filter(Boolean).pop() || draft.targetId
                      : draft.targetId;
                return (
                  <div className="draft-card" key={draft.draftId}>
                    <div className="draft-card-head">
                      <span className="draft-card-kind">
                        {draft.kind === "mindmap" ? t("dr.git.mindmapDraft") : t("dr.git.aiDraft")}
                      </span>
                      <span className="draft-card-path" title={draft.filePath || draft.targetId}>
                        {friendlyPath}
                      </span>
                    </div>
                    {draft.rationale && <div className="draft-rationale">{draft.rationale}</div>}
                    {draft.kind !== "mindmap" && (
                      <div className="draft-diff">
                        {draft.originalText && (
                          <pre className="draft-diff-old">- {draft.originalText.slice(0, 420)}</pre>
                        )}
                        <pre className="draft-diff-new">+ {draft.replacement.slice(0, 600)}</pre>
                      </div>
                    )}
                    <div className="draft-actions">
                      <button
                        type="button"
                        className="vl-modal-text-btn is-danger vl-rev-btn-reject"
                        onClick={() => void onRejectDraft(draft.draftId)}
                      >
                        {t("dr.git.rejectDraft")}
                      </button>
                      {draft.kind !== "mindmap" && (
                        <button
                          type="button"
                          className="vl-modal-pill-btn vl-rev-btn-accept"
                          onClick={() => void onApplyDraft(draft)}
                        >
                          <Check size={12} />
                          <span>{t("dr.git.applyDraft")}</span>
                        </button>
                      )}
                      {draft.filePath && (
                        <button
                          type="button"
                          className="vl-modal-pill-btn is-primary vl-rev-btn-accept"
                          onClick={() => onOpenFile(draft.filePath)}
                        >
                          <span>{t("dr.git.reviewInEditor")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : selectedFile ? (
          diffLoading ? (
            <div className="dp-placeholder">{t("dr.git.loadingDiff")}</div>
          ) : !diffData || diffData.isBinary ? (
            <div className="dp-placeholder">
              {diffData?.isBinary ? t("dr.git.binaryDiff") : t("dr.git.noDiffContent")}
            </div>
          ) : parsedDiff && parsedDiff.unified.length === 0 ? (
            <div className="dp-placeholder">{t("dr.git.noDiffLines")}</div>
          ) : diffLayout === "split" && parsedDiff ? (
            <div className="vl-diff-scroll">
              <table className="vl-diff-table is-split">
                <tbody>
                  {parsedDiff.split.map((row, idx) => (
                    <tr key={idx}>
                      <td className={`vl-diff-ln ${row.left?.kind === "del" ? "is-del" : ""}`}>
                        {row.left?.line ?? ""}
                      </td>
                      <td className={`vl-diff-code ${row.left?.kind === "del" ? "is-del" : ""}`}>
                        {row.left?.text ?? ""}
                      </td>
                      <td className={`vl-diff-ln ${row.right?.kind === "add" ? "is-add" : ""}`}>
                        {row.right?.line ?? ""}
                      </td>
                      <td className={`vl-diff-code ${row.right?.kind === "add" ? "is-add" : ""}`}>
                        {row.right?.text ?? ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : patchHunks.length > 0 ? (
            <div className="vl-diff-scroll">
              {patchHunks.map((hunk, hunkIdx) => (
                <div key={`${hunkIdx}:${hunk.header}`} className={styles.hunkCard}>
                  <div className={styles.hunkHeader}>
                    <span className={styles.hunkRange} title={hunk.header}>
                      {hunk.header}
                    </span>
                    <div className={styles.hunkActions}>
                      {selectedFile.staged ? (
                        <button
                          type="button"
                          className={styles.hunkBtn}
                          onClick={() => void handleApplyHunk(hunk.patch, "unstage")}
                        >
                          {t("dr.git.unstageHunk")}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={styles.hunkBtn}
                            onClick={() => void handleApplyHunk(hunk.patch, "stage")}
                          >
                            {t("dr.git.stageHunk")}
                          </button>
                          <button
                            type="button"
                            className={styles.hunkBtn}
                            onClick={() => void handleApplyHunk(hunk.patch, "discard")}
                          >
                            {t("dr.git.discardHunk")}
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  <table className="vl-diff-table">
                    <tbody>
                      {hunk.rows.map((row, idx) => (
                        <tr key={idx} className={`vl-diff-row is-${row.kind}`}>
                          <td className="vl-diff-ln">{row.oldLine ?? ""}</td>
                          <td className="vl-diff-ln">{row.newLine ?? ""}</td>
                          <td className="vl-diff-sign">
                            {row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}
                          </td>
                          <td className="vl-diff-code">{row.text}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}
            </div>
          ) : parsedDiff ? (
            <div className="vl-diff-scroll">
              <table className="vl-diff-table">
                <tbody>
                  {parsedDiff.unified.map((row, idx) => (
                    <tr key={idx} className={`vl-diff-row is-${row.kind}`}>
                      <td className="vl-diff-ln">{row.oldLine ?? ""}</td>
                      <td className="vl-diff-ln">{row.newLine ?? ""}</td>
                      <td className="vl-diff-sign">
                        {row.kind === "add" ? "+" : row.kind === "del" ? "-" : " "}
                      </td>
                      <td className="vl-diff-code">{row.text}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null
        ) : !projectRoot ? (
          <div className="dp-placeholder">{t("dr.git.noProject")}</div>
        ) : loading && !status ? (
          <div className="dp-placeholder">{t("dr.git.checkingStatus")}</div>
        ) : !status?.isRepo ? (
          <div className="dp-placeholder">{t("dr.git.notRepo")}</div>
        ) : status.files.length === 0 ? (
          <div className="dp-placeholder">{t("dr.git.cleanTree")}</div>
        ) : (
          <div className="vl-changes-scroll">
            <div className={styles.commitBox}>
              <textarea
                className={styles.commitInput}
                rows={2}
                value={commitMessage}
                placeholder={t("dr.git.commitPlaceholder")}
                aria-label={t("dr.git.commitPlaceholder")}
                onChange={(e) => setCommitMessage(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && commitMessage.trim() && !committing) {
                    e.preventDefault();
                    void handleCommit(stagedFiles.length === 0);
                  }
                }}
              />
              <div className={styles.commitActions}>
                <button
                  type="button"
                  className={styles.commitBtn}
                  disabled={!commitMessage.trim() || committing}
                  onClick={() => void handleCommit(stagedFiles.length === 0)}
                >
                  {stagedFiles.length > 0 ? t("dr.git.commitBtn") : t("dr.git.commitAllBtn")}
                </button>
              </div>
            </div>
            {stagedFiles.length > 0 && (
              <section className="vl-git-group">
                <div className="vl-git-group-head">
                  <span>{t("dr.git.stagedGroup")}</span>
                  <span className="vl-git-group-count">{stagedFiles.length}</span>
                </div>
                {stagedFiles.map((file) => {
                  const badge = statusBadge(file.status);
                  const base = file.relativePath.split("/").pop() || file.relativePath;
                  const dir = file.relativePath.includes("/")
                    ? file.relativePath.slice(0, file.relativePath.lastIndexOf("/"))
                    : "";
                  return (
                    <div key={`staged:${file.relativePath}`} className="vl-git-file-row">
                      <button
                        type="button"
                        className="vl-git-file-main"
                        onClick={() => void openDiff(file, true)}
                        title={file.relativePath}
                      >
                        <span className={`vl-git-badge ${badge.cls}`} title={badge.title}>
                          {badge.letter}
                        </span>
                        <span className="vl-git-file-name">{base}</span>
                        {dir && <span className="vl-git-file-dir">{dir}</span>}
                        {(file.additions > 0 || file.deletions > 0) && (
                          <span className="vl-git-stats">
                            {file.additions > 0 && <span className="is-add">+{file.additions}</span>}
                            {file.deletions > 0 && <span className="is-del">-{file.deletions}</span>}
                          </span>
                        )}
                      </button>
                      <div className="vl-git-file-actions">
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title={t("dr.git.openFile")}
                          onClick={() => onOpenFile(file.path)}
                        >
                          <ExternalLink size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title={t("dr.git.unstage")}
                          onClick={() => void handleUnstage(file)}
                        >
                          <Minus size={12} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </section>
            )}

            {unstagedFiles.length > 0 && (
              <section className="vl-git-group">
                <div className="vl-git-group-head">
                  <span>{t("dr.git.unstagedGroup")}</span>
                  <span className="vl-git-group-count">{unstagedFiles.length}</span>
                </div>
                {unstagedFiles.map((file) => {
                  const badge = statusBadge(file.status);
                  const base = file.relativePath.split("/").pop() || file.relativePath;
                  const dir = file.relativePath.includes("/")
                    ? file.relativePath.slice(0, file.relativePath.lastIndexOf("/"))
                    : "";
                  return (
                    <div key={`unstaged:${file.relativePath}`} className="vl-git-file-row">
                      <button
                        type="button"
                        className="vl-git-file-main"
                        onClick={() => void openDiff(file, false)}
                        title={file.relativePath}
                      >
                        <span className={`vl-git-badge ${badge.cls}`} title={badge.title}>
                          {badge.letter}
                        </span>
                        <span className="vl-git-file-name">{base}</span>
                        {dir && <span className="vl-git-file-dir">{dir}</span>}
                        {(file.additions > 0 || file.deletions > 0) && (
                          <span className="vl-git-stats">
                            {file.additions > 0 && <span className="is-add">+{file.additions}</span>}
                            {file.deletions > 0 && <span className="is-del">-{file.deletions}</span>}
                          </span>
                        )}
                      </button>
                      <div className="vl-git-file-actions">
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title={t("dr.git.openFile")}
                          onClick={() => onOpenFile(file.path)}
                        >
                          <ExternalLink size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title={t("dr.git.stage")}
                          onClick={() => void handleStage(file)}
                        >
                          <Plus size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title={t("dr.git.discard")}
                          onClick={() => void handleDiscard(file)}
                        >
                          <RotateCcw size={12} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
