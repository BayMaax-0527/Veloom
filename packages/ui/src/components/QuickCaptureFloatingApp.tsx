import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  QuickInboxImageInput,
  QuickInboxWindowContext,
} from "../../../shared/src/Types.js";
import { formatIpcError } from "../app/ErrorMessages.js";

interface StagedFile {
  id: string;
  path: string;
  name: string;
  inProject: boolean;
  copyToProject: boolean;
}

interface StagedImage extends QuickInboxImageInput {
  id: string;
}

function fileBaseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || filePath;
}

function isPathInsideProject(filePath: string, projectPath: string | undefined): boolean {
  if (!projectPath) return false;
  const normFile = filePath.replace(/\\/g, "/");
  const normRoot = projectPath.replace(/\\/g, "/").replace(/\/+$/, "");
  return normFile.startsWith(`${normRoot}/`);
}

export function QuickCaptureFloatingApp() {
  const [ctx, setCtx] = useState<QuickInboxWindowContext>({
    projects: [],
    activeProjectId: null,
    activeEngineLabel: null,
    theme: "light",
  });
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [text, setText] = useState("");
  const [images, setImages] = useState<StagedImage[]>([]);
  const [files, setFiles] = useState<StagedFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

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
      setCtx(next);
      setSelectedProjectId((prev) => {
        if (prev && next.projects.some((p) => p.id === prev)) return prev;
        return next.activeProjectId || next.projects[0]?.id || "";
      });
      setError(null);
      requestAnimationFrame(() => textareaRef.current?.focus());
    };

    void window.veloom.quickInbox.getContext().then(applyContext).catch(() => {});
    const off = window.veloom.quickInbox.onContext(applyContext);
    return off;
  }, []);

  const activeProject = useMemo(
    () => ctx.projects.find((p) => p.id === selectedProjectId) ?? ctx.projects[0] ?? null,
    [ctx.projects, selectedProjectId]
  );

  // Re-evaluate inProject status if the user switches target space
  useEffect(() => {
    if (!activeProject) return;
    setFiles((prev) =>
      prev.map((item) => {
        const inProject = isPathInsideProject(item.path, activeProject.path);
        return { ...item, inProject, copyToProject: inProject ? false : item.copyToProject };
      })
    );
  }, [activeProject]);

  // Keep independent Electron window height synced cleanly to the card content
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const syncSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.height > 0) {
        void window.veloom.quickInbox.resizeWindow(Math.ceil(rect.height) + 20);
      }
    };
    syncSize();
    const observer = new ResizeObserver(syncSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) {
        event.preventDefault();
        void window.veloom.quickInbox.hideWindow();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [submitting]);

  function appendHostFilePaths(hostPaths: string[]) {
    if (!hostPaths.length) return;
    setError(null);
    setFiles((prev) => {
      const existing = new Set(prev.map((f) => f.path));
      const added: StagedFile[] = [];
      for (const p of hostPaths) {
        if (!p || existing.has(p)) continue;
        existing.add(p);
        const inProject = isPathInsideProject(p, activeProject?.path);
        added.push({
          id: crypto.randomUUID(),
          path: p,
          name: fileBaseName(p),
          inProject,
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
    setError(null);
    for (const item of imageItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        const base64 = result.includes(",") ? result.split(",")[1] : "";
        if (!base64) return;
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
    if (dropped.length === 0) return;
    const paths = window.veloom.quickInbox.getDroppedFilePaths(dropped);
    appendHostFilePaths(paths);
  }

  async function handlePickFiles() {
    const picked = await window.veloom.quickInbox.pickFiles().catch(() => []);
    appendHostFilePaths(picked);
  }

  async function handleSubmit() {
    if (!activeProject) {
      setError("请先在 Veloom 主窗口打开一个项目空间");
      return;
    }
    if (!text.trim() && images.length === 0 && files.length === 0) {
      setError("输入文字、粘贴截图或拖入本地文件后即可投入");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const res = await window.veloom.quickInbox.submit({
        projectId: activeProject.id,
        text: text.trim() || undefined,
        images: images.map(({ fileName, mimeType, dataBase64 }) => ({ fileName, mimeType, dataBase64 })),
        files: files.map(({ path, copyToProject, inProject }) => ({
          path,
          copyToProject: inProject ? false : copyToProject,
        })),
      });
      if (!res.ok) {
        setError(res.error || "收集失败，请重试");
        return;
      }
      setText("");
      setImages([]);
      setFiles([]);
      setError(null);
      await window.veloom.quickInbox.hideWindow();
    } catch (err) {
      setError(formatIpcError(err, "收集失败，请重试"));
    } finally {
      setSubmitting(false);
    }
  }

  function handleChangeProject(nextProjectId: string) {
    setSelectedProjectId(nextProjectId);
    void window.veloom.quickInbox
      .getContext(nextProjectId)
      .then((next) => setCtx((prev) => ({ ...prev, activeEngineLabel: next.activeEngineLabel })))
      .catch(() => {});
  }

  const canSubmit = Boolean(activeProject && (text.trim() || images.length > 0 || files.length > 0) && !submitting);

  return (
    <div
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
      <div ref={cardRef} className={`vl-float-card${dragging ? " is-dragging" : ""}`}>
        <header className="vl-float-head">
          <div className="vl-float-head-left">
            <span className="vl-float-mark" aria-hidden="true">
              <Sparkles size={13} />
            </span>
            {ctx.projects.length > 0 ? (
              <select
                className="vl-float-space-select"
                aria-label="选择目标脉络空间"
                value={activeProject?.id ?? ""}
                onChange={(e) => handleChangeProject(e.target.value)}
              >
                {ctx.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            ) : (
              <span className="vl-float-space-empty">未选择项目空间</span>
            )}
            <span className="vl-float-engine-pill">
              {ctx.activeEngineLabel ? `后台脉络 · ${ctx.activeEngineLabel}` : "暂存本地 · 待引擎就绪"}
            </span>
          </div>

          <button
            type="button"
            className="vl-float-close"
            title="收起浮窗 (Esc)"
            aria-label="收起浮窗"
            onClick={() => void window.veloom.quickInbox.hideWindow()}
          >
            <X size={14} />
          </button>
        </header>

        <textarea
          ref={textareaRef}
          className="vl-float-input"
          rows={3}
          autoFocus
          placeholder="丢入灵感、链接、⌘V 粘贴截图，或拖入任意本地文件… 后台自动按脉络规则整理"
          value={text}
          onChange={(e) => setText(e.target.value)}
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
                  aria-label="移除截图"
                  onClick={() => setImages((prev) => prev.filter((item) => item.id !== img.id))}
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
                {file.inProject ? (
                  <span className="vl-float-chip-tag">
                    <FolderOpen size={11} />
                    项目内原件
                  </span>
                ) : (
                  <button
                    type="button"
                    className={`vl-float-disposition-btn${file.copyToProject ? " is-copy" : ""}`}
                    title={
                      file.copyToProject
                        ? "已开启：将复制一份到项目目录，点击切换回「留在原地」"
                        : "默认留在原地不拷贝，点击切换为「复制入项目」"
                    }
                    onClick={() =>
                      setFiles((prev) =>
                        prev.map((item) =>
                          item.id === file.id ? { ...item, copyToProject: !item.copyToProject } : item
                        )
                      )
                    }
                  >
                    <FolderInput size={11} />
                    <span>{file.copyToProject ? "复制入项目" : "留在原地"}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="vl-float-chip-remove"
                  aria-label="移除文件"
                  onClick={() => setFiles((prev) => prev.filter((item) => item.id !== file.id))}
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="vl-float-error" role="alert">
            {error}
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
              <span>添加本地文件</span>
            </button>
            <span className="vl-float-hint">原件按天留在本地，不写入项目目录</span>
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
