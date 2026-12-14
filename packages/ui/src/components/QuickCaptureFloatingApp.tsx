import type React from "react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  File as FileIcon,
  FolderInput,
  FolderOpen,
  Image as ImageIcon,
  Paperclip,
  Send,
  Sparkles,
  X,
} from "lucide-react";
import type {
  LoomDomainScope,
  QuickInboxImageInput,
  QuickInboxWindowContext,
} from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";
import { SpeechInlineOverlays, SpeechMicButton, SpeechVoiceCapsule } from "./SpeechVoiceBar.js";
import { useSpeechRecorder } from "./UseSpeechRecorder.js";

interface StagedFile {
  id: string;
  path: string;
  name: string;
  inWorkspace: boolean;
  copyToProject: boolean;
}

interface StagedImage extends QuickInboxImageInput {
  id: string;
}

function fileBaseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || filePath;
}

function isPathInsideProject(filePath: string, projectPath: string | null | undefined): boolean {
  if (!projectPath) return false;
  const normFile = filePath.replace(/\\/g, "/");
  const normRoot = projectPath.replace(/\\/g, "/").replace(/\/+$/, "");
  return normFile.startsWith(`${normRoot}/`);
}

export function QuickCaptureFloatingApp() {
  const [ctx, setCtx] = useState<QuickInboxWindowContext>({
    projects: [],
    activeProjectId: null,
    activeWorkspaceName: null,
    activeWorkspacePath: null,
    activeEngineLabel: null,
    theme: "light",
  });
  const [domainScope, setDomainScope] = useState<LoomDomainScope>("work");
  const [text, setText] = useState("");
  const [images, setImages] = useState<StagedImage[]>([]);
  const [files, setFiles] = useState<StagedFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successNote, setSuccessNote] = useState<string | null>(null);

  const draftRevision = useRef(0);
  const textRevision = useRef(0);
  const saving = useRef(false);
  const successTimer = useRef<number | undefined>(undefined);
  const markEdited = () => {
    draftRevision.current++;
  };
  useEffect(() => () => window.clearTimeout(successTimer.current), []);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const speech = useSpeechRecorder({
    value: text,
    onChange: setText,
    textareaRef,
    disabled: submitting,
    onBeforeApplyText: () => {
      markEdited();
      textRevision.current++;
    },
    onNotice: (msg) => setSuccessNote(msg),
  });

  useEffect(() => {
    document.documentElement.classList.add("vl-float-root");
    document.body.classList.add("vl-float-root");
    return () => {
      document.documentElement.classList.remove("vl-float-root");
      document.body.classList.remove("vl-float-root");
    };
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", ctx.theme);
  }, [ctx.theme]);

  useEffect(() => {
    const applyContext = (next: QuickInboxWindowContext) => {
      markEdited();
      setCtx(next);
      setError(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
    };

    void window.veloom.quickInbox
      .getContext()
      .then(applyContext)
      .catch(() => {});
    const off = window.veloom.quickInbox.onContext(applyContext);
    return off;
  }, []);

  const activeWorkspacePath =
    ctx.activeWorkspacePath ?? ctx.projects.find((p) => p.id === ctx.activeProjectId)?.path ?? null;
  const activeWorkspaceName =
    ctx.activeWorkspaceName ?? ctx.projects.find((p) => p.id === ctx.activeProjectId)?.name ?? null;

  useEffect(() => {
    setFiles((prev) =>
      prev.map((item) => {
        const inWorkspace = isPathInsideProject(item.path, activeWorkspacePath);
        return { ...item, inWorkspace, copyToProject: inWorkspace ? false : item.copyToProject };
      })
    );
  }, [activeWorkspacePath]);

  // Keep independent Electron window height synced cleanly to the card + transparent shadow bleed
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const syncSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.height > 0) {
        void window.veloom.quickInbox.resizeWindow(Math.ceil(rect.height));
      }
    };
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.hidden && speech.phase === "recording") {
        void speech.stop();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [speech]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) {
        event.preventDefault();
        if (speech.phase === "recording") {
          void speech.cancel();
          return;
        }
        void window.veloom.quickInbox.hideWindow();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [submitting, speech]);

  function appendHostFilePaths(hostPaths: string[]) {
    if (!hostPaths.length) return;
    markEdited();
    setError(null);
    setFiles((prev) => {
      const existing = new Set(prev.map((f) => f.path));
      const added: StagedFile[] = [];
      for (const p of hostPaths) {
        if (!p || existing.has(p)) continue;
        existing.add(p);
        const inWorkspace = isPathInsideProject(p, activeWorkspacePath);
        added.push({
          id: crypto.randomUUID(),
          path: p,
          name: fileBaseName(p),
          inWorkspace,
          copyToProject: false,
        });
      }
      return [...prev, ...added].slice(0, 8);
    });
  }

  function handlePaste(event: React.ClipboardEvent) {
    const items = event.clipboardData?.items;
    if (!items) return;
    const imageItems = Array.from(items).filter((item) => item.type.startsWith("image/"));
    if (imageItems.length === 0) return;
    event.preventDefault();
    markEdited();
    setError(null);
    for (const item of imageItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const base64 = result.includes(",") ? result.split(",")[1] : "";
        if (!base64) return;
        markEdited();
        setImages((prev) =>
          [
            ...prev,
            {
              id: crypto.randomUUID(),
              fileName: file.name || `截图-${new Date().toTimeString().slice(0, 8).replace(/:/g, "")}.png`,
              mimeType: file.type || "image/png",
              dataBase64: base64,
            },
          ].slice(0, 6)
        );
      };
      reader.readAsDataURL(file);
    }
  }

  function handleDrop(event: React.DragEvent) {
    event.preventDefault();
    setDragging(false);
    const dropped = Array.from(event.dataTransfer.files ?? []);
    const paths = dropped.length > 0 ? window.veloom.quickInbox.getDroppedFilePaths(dropped) : [];
    const uriList = event.dataTransfer.getData("text/uri-list");
    if (uriList) {
      for (const line of uriList.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith("file://")) continue;
        try {
          const decoded = decodeURIComponent(new URL(trimmed).pathname);
          if (decoded && !paths.includes(decoded)) paths.push(decoded);
        } catch {
          // ignore invalid URI
        }
      }
    }
    if (paths.length > 0) appendHostFilePaths(paths);
  }

  async function handlePickFiles() {
    markEdited();
    const picked = await window.veloom.quickInbox.pickFiles().catch(() => []);
    appendHostFilePaths(picked);
  }

  async function handleSubmit() {
    if (saving.current) return;
    if (!text.trim() && images.length === 0 && files.length === 0) {
      setError("输入文字、粘贴截图或拖入本地文件后即可投入");
      return;
    }
    saving.current = true;
    window.clearTimeout(successTimer.current);
    const submittedRevision = draftRevision.current;
    const submittedTextRevision = textRevision.current;
    const submittedImages = new Set(images.map((image) => image.id));
    const submittedFiles = new Map(files.map((file) => [file.id, file]));
    setSubmitting(true);
    setSuccessNote(null);
    setError(null);
    try {
      const res = await window.veloom.quickInbox.submit({
        projectId: ctx.activeProjectId ?? undefined,
        domainScope,
        text: text.trim() || undefined,
        images: images.map(({ fileName, mimeType, dataBase64 }) => ({ fileName, mimeType, dataBase64 })),
        files: files.map(({ path, copyToProject, inWorkspace }) => ({
          path,
          copyToProject: inWorkspace ? false : copyToProject,
        })),
      });
      if (!res.ok) {
        setError(res.error || "收集失败，请重试");
        return;
      }
      if (textRevision.current === submittedTextRevision) setText("");
      setImages((current) => current.filter((item) => !submittedImages.has(item.id)));
      setFiles((current) =>
        current.filter((item) => {
          const sent = submittedFiles.get(item.id);
          return !sent || item.copyToProject !== sent.copyToProject || item.inWorkspace !== sent.inWorkspace;
        })
      );
      setError(null);
      setSuccessNote("已保存到本机收集箱。授权后，更新脉络时会整理文字。");
      successTimer.current = window.setTimeout(() => {
        setSuccessNote(null);
        if (draftRevision.current === submittedRevision) void window.veloom.quickInbox.hideWindow();
      }, 650);
    } catch (err) {
      setError(formatIpcError(err, "收集失败，请重试"));
    } finally {
      saving.current = false;
      setSubmitting(false);
    }
  }

  const isSpeechCapsuleActive = speech.phase === "recording" || speech.phase === "finalizing";
  const canSubmit = Boolean(
    (text.trim() || images.length > 0 || files.length > 0) && !submitting && !speech.active
  );

  return (
    <div
      ref={stageRef}
      className="vl-float-stage"
      onDragOver={(e) => {
        e.preventDefault();
        if (!dragging) setDragging(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragging(false);
      }}
      onDrop={handleDrop}
      onPaste={handlePaste}
    >
      <div className={`vl-float-card${dragging ? " is-dragging" : ""}`}>
        <header className="vl-float-head">
          <div className="vl-float-head-left">
            <Sparkles size={14} className="vl-float-head-icon" aria-hidden="true" />
            <span className="vl-float-head-title">快捷收集</span>
            <span className="vl-float-head-dot-sep" aria-hidden="true">
              ·
            </span>
            <span className="vl-float-engine-status" title="原件存入本机收集箱，允许读取后可手动更新脉络">
              <span
                className={`vl-float-status-dot${ctx.activeEngineLabel ? " is-ready" : ""}`}
                aria-hidden="true"
              />
              <span>{ctx.activeEngineLabel || "暂存本机"}</span>
            </span>
          </div>

          <div className="vl-float-head-right">
            <div className="vl-float-domain-toggle" role="group" aria-label="归属分类">
              <button
                type="button"
                className={domainScope === "work" ? "is-active" : undefined}
                onClick={() => {
                  markEdited();
                  setDomainScope("work");
                }}
              >
                工作
              </button>
              <button
                type="button"
                className={domainScope === "personal" ? "is-active" : undefined}
                onClick={() => {
                  markEdited();
                  setDomainScope("personal");
                }}
              >
                个人
              </button>
            </div>
            <button
              type="button"
              className="vl-float-close"
              data-tooltip="收起浮窗 (Esc)"
              aria-label="收起浮窗"
              onClick={() => void window.veloom.quickInbox.hideWindow()}
            >
              <X size={15} />
            </button>
          </div>
        </header>

        <textarea
          ref={textareaRef}
          className="vl-float-input"
          rows={3}
          autoFocus
          placeholder="记录灵感、链接、⌘V 粘贴截图，或拖入本地文件…"
          value={text}
          onChange={(e) => {
            markEdited();
            textRevision.current++;
            setText(e.target.value);
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && canSubmit) {
              e.preventDefault();
              void handleSubmit();
            }
          }}
        />

        {(images.length > 0 || files.length > 0) && (
          <div className="vl-float-attachments" aria-label="已附带内容">
            {images.map((img) => (
              <div className="vl-float-chip" key={img.id}>
                <img
                  src={`data:${img.mimeType};base64,${img.dataBase64}`}
                  alt={img.fileName}
                  className="vl-float-chip-thumb"
                />
                <span className="vl-float-chip-name" title={img.fileName}>
                  {img.fileName}
                </span>
                <span className="vl-float-chip-tag">
                  <ImageIcon size={11} />
                  本地留存
                </span>
                <button
                  type="button"
                  className="vl-float-chip-remove"
                  data-tooltip="移除截图"
                  aria-label="移除截图"
                  onClick={() => {
                    markEdited();
                    setImages((prev) => prev.filter((item) => item.id !== img.id));
                  }}
                >
                  <X size={12} />
                </button>
              </div>
            ))}

            {files.map((file) => (
              <div className="vl-float-chip" key={file.id}>
                <FileIcon size={13} className="vl-float-chip-icon" />
                <span className="vl-float-chip-name" title={file.path}>
                  {file.name}
                </span>
                {file.inWorkspace ? (
                  <span className="vl-float-chip-tag">
                    <FolderOpen size={11} />
                    工作区内原件
                  </span>
                ) : (
                  <button
                    type="button"
                    className={`vl-float-disposition-btn${file.copyToProject ? " is-copy" : ""}`}
                    disabled={!activeWorkspacePath}
                    title={
                      !activeWorkspacePath
                        ? "当前未打开工作区，文件将留在原地"
                        : file.copyToProject
                          ? `已开启：将复制一份到「${activeWorkspaceName}」，点击切换回「留在原地」`
                          : `默认留在原地不拷贝，点击切换为「复制入 ${activeWorkspaceName ?? "工作区"}」`
                    }
                    onClick={() => {
                      markEdited();
                      setFiles((prev) =>
                        prev.map((item) =>
                          item.id === file.id ? { ...item, copyToProject: !item.copyToProject } : item
                        )
                      );
                    }}
                  >
                    <FolderInput size={11} />
                    <span>
                      {file.copyToProject ? `复制入 ${activeWorkspaceName ?? "工作区"}` : "留在原地"}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className="vl-float-chip-remove"
                  data-tooltip="移除文件"
                  aria-label="移除文件"
                  onClick={() => {
                    markEdited();
                    setFiles((prev) => prev.filter((item) => item.id !== file.id));
                  }}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        <SpeechInlineOverlays speech={speech} compact />

        {error && (
          <div className="vl-float-error" role="alert">
            {error}
          </div>
        )}
        {successNote && (
          <div className="vl-float-success" role="status">
            {successNote}
          </div>
        )}

        <footer className="vl-float-foot">
          <div className="vl-float-foot-left">
            <button
              type="button"
              className="vl-float-attach-btn"
              disabled={submitting}
              onClick={() => void handlePickFiles()}
            >
              <Paperclip size={13} />
              <span>添加文件</span>
            </button>
            {isSpeechCapsuleActive ? (
              <SpeechVoiceCapsule speech={speech} size="panel" />
            ) : (
              <>
                <SpeechMicButton speech={speech} withLabel disabled={submitting} />
                <span className="vl-float-hint">
                  按天存至本机 · 归入「{domainScope === "personal" ? "个人" : "工作"}」
                </span>
              </>
            )}
          </div>

          <button
            type="button"
            className="vl-float-submit"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
          >
            <Send size={13} />
            <span>{submitting ? "正在记入…" : "投入沉淀"}</span>
            <kbd>⌘↵</kbd>
          </button>
        </footer>
      </div>
    </div>
  );
}
