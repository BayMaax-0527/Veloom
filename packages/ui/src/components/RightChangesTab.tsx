import type { CanvasDraftRecord, GitDiffResult, GitFileChange, GitStatusResult } from "@veloom/shared";
import { sameWorkspacePath, workspacePathCompareKey } from "@veloom/shared/WorkspacePath.js";
import {
  ArrowLeft,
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
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../app/UseLocale.js";
import { getVeloomClient } from "../services/VeloomClient.js";
import { confirmAction } from "./ConfirmDialog.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";
import { useFloatingToast } from "./FloatingToast.js";
import { buildDiffRows, parsePatchHunks, statusBadge } from "./RightChangesDiffHelpers.js";
import styles from "./RightChangesTab.module.css";
import { RightDraftCard } from "./RightDraftCard.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
import {
  consumePendingWorkbenchFocus,
  peekPendingWorkbenchFocus,
  subscribeWorkbenchFocus,
} from "./WorkbenchFocusEvents.js";

type ChangesSubTab = "git" | "drafts";

interface RightChangesTabProps {
  projectRoot: string | null;
  active: boolean;
  initialSubTab?: ChangesSubTab;
  subTabSeq?: number;
  fileChangedSignal?: { filePath: string; seq: number } | null;
  drafts: CanvasDraftRecord[];
  onOpenFile: (filePath: string, line?: number) => void;
  onApplyDraft: (draft: CanvasDraftRecord) => Promise<void>;
  onRejectDraft: (draftId: string) => Promise<void>;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onSendDiffToChat?: (prompt: string) => void | boolean | Promise<void | boolean>;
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
  const pendingFocus = peekPendingWorkbenchFocus();
  const initialFocusRef = useRef(
    pendingFocus &&
      pendingFocus.view !== "file" &&
      projectRoot &&
      sameWorkspacePath(pendingFocus.projectRoot, projectRoot)
      ? pendingFocus
      : null
  );
  const [subTab, setSubTab] = useState<ChangesSubTab>(() => {
    const pending = initialFocusRef.current;
    if (pending?.view === "changes_drafts") return "drafts";
    if (pending?.view === "changes_git") return "git";
    return initialSubTab;
  });
  const [focusedDraftId, setFocusedDraftId] = useState<string | null>(() =>
    initialFocusRef.current?.view === "changes_drafts" ? (initialFocusRef.current.draftId ?? null) : null
  );
  const userPickedSubTabRef = useRef(Boolean(initialFocusRef.current));
  const autoSwitchedDraftsRef = useRef(false);
  const prevSubTabTriggerRef = useRef<{ tab: ChangesSubTab; seq: number | undefined }>({
    tab: initialSubTab,
    seq: subTabSeq,
  });
  useEffect(() => {
    if (
      prevSubTabTriggerRef.current.tab === initialSubTab &&
      prevSubTabTriggerRef.current.seq === subTabSeq
    ) {
      return;
    }
    prevSubTabTriggerRef.current = { tab: initialSubTab, seq: subTabSeq };
    userPickedSubTabRef.current = initialSubTab !== "git";
    setSubTab(initialSubTab);
  }, [initialSubTab, subTabSeq]);
  useEffect(() => {
    if (initialFocusRef.current && peekPendingWorkbenchFocus() === initialFocusRef.current)
      consumePendingWorkbenchFocus();
    return subscribeWorkbenchFocus((req) => {
      if (!projectRoot || !sameWorkspacePath(req.projectRoot, projectRoot) || req.view === "file") return;
      consumePendingWorkbenchFocus();
      if (req.view === "changes_drafts") {
        userPickedSubTabRef.current = true;
        setSubTab("drafts");
        setFocusedDraftId(req.draftId ?? null);
      } else if (req.view === "changes_git") {
        userPickedSubTabRef.current = true;
        setSubTab("git");
        setFocusedDraftId(null);
      }
    });
  }, [projectRoot]);
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedFile, setSelectedFile] = useState<{ file: GitFileChange; staged: boolean } | null>(null);
  const [diffData, setDiffData] = useState<GitDiffResult | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffLayout, setDiffLayout] = useState<"unified" | "split">("unified");
  const [commitMessage, setCommitMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [applyingHunk, setApplyingHunk] = useState(false);
  const applyingHunkRef = useRef(false);
  const [busyDraftFiles, setBusyDraftFiles] = useState<ReadonlySet<string>>(() => new Set());
  const busyDraftFilesRef = useRef<Set<string>>(new Set());

  const runWithDraftFileLock = useCallback(async (filePath: string | undefined, fn: () => Promise<void>) => {
    const key = filePath ? workspacePathCompareKey(filePath) : "";
    if (!key) {
      await fn();
      return;
    }
    if (busyDraftFilesRef.current.has(key)) return;
    busyDraftFilesRef.current.add(key);
    setBusyDraftFiles(new Set(busyDraftFilesRef.current));
    try {
      await fn();
    } finally {
      busyDraftFilesRef.current.delete(key);
      setBusyDraftFiles(new Set(busyDraftFilesRef.current));
    }
  }, []);
  const mountedRef = useRef(true);
  const projectRootRef = useRef(projectRoot);
  projectRootRef.current = projectRoot;
  const selectedFileRef = useRef(selectedFile);
  selectedFileRef.current = selectedFile;
  const statusSeqRef = useRef(0);
  const diffSeqRef = useRef(0);
  const toast = useFloatingToast();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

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
      const res = await getVeloomClient().git.status(projectRoot);
      if (statusSeqRef.current !== seq) return;
      setStatus(res);
    } catch {
      if (statusSeqRef.current !== seq) return;
      setStatus({ isRepo: false, branch: null, ahead: 0, behind: 0, files: [] });
    } finally {
      if (statusSeqRef.current === seq) setLoading(false);
    }
  }, [projectRoot]);

  const prevResetRootRef = useRef(projectRoot);
  useEffect(() => {
    if (prevResetRootRef.current === projectRoot) return;
    prevResetRootRef.current = projectRoot;
    diffSeqRef.current += 1;
    userPickedSubTabRef.current = false;
    autoSwitchedDraftsRef.current = false;
    setFocusedDraftId(null);
    setSelectedFile(null);
    setDiffData(null);
    setDiffLoading(false);
  }, [projectRoot]);

  // In non-Git folders, default to Pending Drafts instead of an empty Git error
  useEffect(() => {
    if (
      !loading &&
      status &&
      !status.isRepo &&
      subTab === "git" &&
      !userPickedSubTabRef.current &&
      !autoSwitchedDraftsRef.current
    ) {
      autoSwitchedDraftsRef.current = true;
      setSubTab("drafts");
    }
  }, [loading, status, subTab]);

  useEffect(() => {
    if (active) void loadGitStatus();
  }, [active, loadGitStatus]);

  const fileChangedSeq = fileChangedSignal?.seq;
  useEffect(() => {
    if (active && fileChangedSeq !== undefined) {
      void loadGitStatus();
    }
  }, [active, fileChangedSeq, loadGitStatus]);

  const openDiff = useCallback(
    async (file: GitFileChange, staged: boolean) => {
      if (!projectRoot) return;
      const seq = ++diffSeqRef.current;
      setSelectedFile({ file, staged });
      setDiffLoading(true);
      try {
        const res = await getVeloomClient().git.diff(projectRoot, file.relativePath, staged);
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
          onRegisterSendAction(async () => {
            const snippet = (diffData.patch || "").slice(0, 6000);
            const res = await onSendDiffToChat(
              t("dr.git.promptFileDiff", {
                path: selectedFile.file.relativePath,
                scope: selectedFile.staged ? t("dr.git.staged") : t("dr.field.workspace"),
                snippet,
              })
            );
            return res !== false;
          });
        } else {
          onRegisterSendAction(null);
        }
      } else if (status.files.length > 0) {
        onRegisterSendAction(async () => {
          const summary = status.files
            .slice(0, 40)
            .map(
              (f) =>
                `- [${statusBadge(f.status).letter}] \`${f.relativePath}\` (+${f.additions} / -${f.deletions})`
            )
            .join("\n");
          const res = await onSendDiffToChat(
            t("dr.git.promptSummary", {
              branch: status.branch ?? "HEAD",
              count: status.files.length,
              summary,
            })
          );
          return res !== false;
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
      const res = await getVeloomClient().git.commit(projectRoot, msg, stageAll);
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
    if (!projectRoot || !selectedFile || applyingHunkRef.current) return;
    const targetRoot = projectRoot;
    const targetPath = selectedFile.file.relativePath;
    const targetStaged = selectedFile.staged;
    const isSameSelection = () =>
      mountedRef.current &&
      projectRootRef.current === targetRoot &&
      selectedFileRef.current?.file.relativePath === targetPath &&
      selectedFileRef.current?.staged === targetStaged;
    if (mode === "discard") {
      const confirmed = await confirmAction({
        title: t("dr.git.discardHunk"),
        description: targetPath,
        confirmLabel: t("dr.git.discardHunk"),
        tone: "danger",
      });
      if (!confirmed || !isSameSelection()) return;
    }
    if (applyingHunkRef.current) return;
    applyingHunkRef.current = true;
    setApplyingHunk(true);
    try {
      const res = await getVeloomClient().git.applyHunk(targetRoot, hunkPatch, mode);
      if (!mountedRef.current || projectRootRef.current !== targetRoot) return;
      if (!res.ok) {
        flash(res.error || t("dr.git.hunkFailed"));
        return;
      }
      flash(t("dr.git.hunkApplied"));
      await loadGitStatus();
      if (!isSameSelection()) return;
      const seq = ++diffSeqRef.current;
      const refreshed = await getVeloomClient().git.diff(targetRoot, targetPath, targetStaged);
      if (!isSameSelection() || diffSeqRef.current !== seq) return;
      if (!refreshed.patch.includes("@@ ")) {
        setSelectedFile(null);
        setDiffData(null);
      } else {
        setDiffData(refreshed);
      }
    } catch (err) {
      if (mountedRef.current && projectRootRef.current === targetRoot) {
        flash(err instanceof Error ? err.message : t("dr.git.hunkFailed"));
      }
    } finally {
      applyingHunkRef.current = false;
      if (mountedRef.current) setApplyingHunk(false);
    }
  };

  const handleStage = async (file: GitFileChange) => {
    if (!projectRoot) return;
    try {
      await getVeloomClient().git.stage(projectRoot, file.relativePath);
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
      await getVeloomClient().git.unstage(projectRoot, file.relativePath);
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
      await getVeloomClient().git.discard(projectRoot, file.relativePath, file.status === "untracked");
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

  const toolbarItems: ToolbarActionItem[] =
    subTab === "git" && selectedFile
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
          ...(subTab === "drafts" && drafts.length > 0
            ? [
                {
                  id: "draft-diff-layout",
                  label: diffLayout === "unified" ? t("dr.git.splitDiff") : t("dr.git.unifiedDiff"),
                  icon: diffLayout === "unified" ? <Columns2 size={13} /> : <Rows2 size={13} />,
                  priority: 15,
                  onSelect: () => setDiffLayout((m) => (m === "unified" ? "split" : "unified")),
                } satisfies ToolbarActionItem,
              ]
            : []),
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
        {subTab === "git" && selectedFile ? (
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
                onSelect: () => {
                  userPickedSubTabRef.current = true;
                  setSubTab("git");
                },
              },
              {
                id: "drafts",
                label: t("dr.git.tabDrafts"),
                count: drafts.length > 0 ? drafts.length : undefined,
                active: subTab === "drafts",
                onSelect: () => {
                  userPickedSubTabRef.current = true;
                  setSubTab("drafts");
                },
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
                const fileKey = draft.filePath ? workspacePathCompareKey(draft.filePath) : "";
                return (
                  <RightDraftCard
                    key={draft.draftId}
                    draft={draft}
                    projectRoot={projectRoot}
                    layout={diffLayout}
                    focused={focusedDraftId === draft.draftId}
                    fileBusy={Boolean(fileKey && busyDraftFiles.has(fileKey))}
                    onToggleLayout={() => setDiffLayout((m) => (m === "unified" ? "split" : "unified"))}
                    onOpenFile={(filePath) => onOpenFile(filePath)}
                    onApplyDraft={(d) => runWithDraftFileLock(d.filePath, () => onApplyDraft(d))}
                    onRejectDraft={(id) => runWithDraftFileLock(draft.filePath, () => onRejectDraft(id))}
                  />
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
                          disabled={applyingHunk}
                          onClick={() => void handleApplyHunk(hunk.patch, "unstage")}
                        >
                          {t("dr.git.unstageHunk")}
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={styles.hunkBtn}
                            disabled={applyingHunk}
                            onClick={() => void handleApplyHunk(hunk.patch, "stage")}
                          >
                            {t("dr.git.stageHunk")}
                          </button>
                          <button
                            type="button"
                            className={styles.hunkBtn}
                            disabled={applyingHunk}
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
                        aria-label={file.relativePath}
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
                          aria-label={t("dr.git.openFile")}
                          onClick={() => onOpenFile(file.path)}
                        >
                          <ExternalLink size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title={t("dr.git.unstage")}
                          aria-label={t("dr.git.unstage")}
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
                        aria-label={file.relativePath}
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
                          aria-label={t("dr.git.openFile")}
                          onClick={() => onOpenFile(file.path)}
                        >
                          <ExternalLink size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title={t("dr.git.stage")}
                          aria-label={t("dr.git.stage")}
                          onClick={() => void handleStage(file)}
                        >
                          <Plus size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn-sm"
                          title={t("dr.git.discard")}
                          aria-label={t("dr.git.discard")}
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
