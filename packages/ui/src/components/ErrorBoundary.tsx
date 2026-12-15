import { tryGetVeloomClient } from "../services/VeloomClient.js";
import React from "react";
import { AlertTriangle, RefreshCw, RotateCcw } from "lucide-react";

const STALE_CHUNK_RE =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError|Loading chunk .* failed/i;

export function isStaleChunkError(error: Error | null): boolean {
  if (!error) return false;
  const msg = `${error.name || ""} ${error.message || ""}`;
  return STALE_CHUNK_RE.test(msg);
}

export interface ErrorBoundaryProps {
  children: React.ReactNode;
  variant?: "page" | "panel" | "inline";
  title?: string;
  description?: string;
  /** Changing resetKey automatically clears a caught error (e.g. switching tab or file). */
  resetKey?: string | number | null;
  secondaryAction?: {
    label: string;
    onClick: () => void;
  };
  onError?: (error: Error, info: React.ErrorInfo) => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    const scope = this.props.title || this.props.variant || "panel";
    console.error(`[Veloom ErrorBoundary:${scope}]`, error, info);
    void tryGetVeloomClient()
      ?.diagnostics?.reportRendererError?.({
        source: "error-boundary",
        message: `[${scope}] ${error?.message || String(error)}`.slice(0, 1800),
        stack: error?.stack?.slice(0, 3800),
        componentStack: info?.componentStack?.slice(0, 3800),
      })
      .catch(() => {});
    this.props.onError?.(error, info);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleReset = (): void => {
    this.setState({ error: null });
  };

  private handleHardReload = (): void => {
    window.location.reload();
  };

  render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const variant = this.props.variant ?? "panel";
    const staleChunk = isStaleChunkError(error);
    const title = staleChunk
      ? "界面资源已更新"
      : (this.props.title ?? (variant === "page" ? "界面遇到未预期异常" : "当前视图加载异常"));
    const description = staleChunk
      ? "当前窗口加载的是较早版本的构建产物，刷新窗口即可恢复正常显示，本地数据不受影响。"
      : (this.props.description ??
        (variant === "page"
          ? "本地对话、文件与脉络数据均已安全保存，你可以尝试恢复或重新加载界面。"
          : "该面板出现渲染异常，但其他区域与本地数据未受影响。"));
    const detail = error.message || String(error);

    return (
      <div className={`vl-error-boundary vl-error-boundary--${variant}`} role="alert">
        <div className="vl-error-boundary-card">
          <div className={`vl-error-boundary-head${staleChunk ? " is-update" : ""}`}>
            {staleChunk ? (
              <RefreshCw size={variant === "inline" ? 15 : 18} aria-hidden="true" />
            ) : (
              <AlertTriangle size={variant === "inline" ? 16 : 18} aria-hidden="true" />
            )}
            <h3>{title}</h3>
          </div>
          <p className="vl-error-boundary-desc">{description}</p>
          {detail && (
            <pre className="vl-error-boundary-detail" title={detail}>
              {detail.length > 360 ? `${detail.slice(0, 360)}…` : detail}
            </pre>
          )}
          <div className="vl-error-boundary-actions">
            {staleChunk ? (
              <button type="button" className="vl-error-boundary-btn primary" onClick={this.handleHardReload}>
                <RefreshCw size={13} aria-hidden="true" />
                <span>刷新窗口</span>
              </button>
            ) : (
              <button type="button" className="vl-error-boundary-btn primary" onClick={this.handleReset}>
                <RotateCcw size={13} aria-hidden="true" />
                <span>重试恢复</span>
              </button>
            )}
            {this.props.secondaryAction && (
              <button
                type="button"
                className="vl-error-boundary-btn"
                onClick={() => {
                  this.setState({ error: null });
                  this.props.secondaryAction?.onClick();
                }}
              >
                {this.props.secondaryAction.label}
              </button>
            )}
            {!staleChunk && variant === "page" && (
              <button type="button" className="vl-error-boundary-btn" onClick={this.handleHardReload}>
                重新加载窗口
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
