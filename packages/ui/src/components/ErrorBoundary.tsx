import { subscribeLocale, t } from "@veloom/shared/I18n.js";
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
  private unsubscribeLocale?: () => void;

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidMount(): void {
    this.unsubscribeLocale = subscribeLocale(() => {
      if (this.state.error) this.forceUpdate();
    });
  }

  componentWillUnmount(): void {
    this.unsubscribeLocale?.();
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
      ? t("cc.errBoundary.staleTitle")
      : (this.props.title ??
        (variant === "page" ? t("cc.errBoundary.pageTitle") : t("cc.errBoundary.panelTitle")));
    const description = staleChunk
      ? t("cc.errBoundary.staleDesc")
      : (this.props.description ??
        (variant === "page" ? t("cc.errBoundary.pageDesc") : t("cc.errBoundary.panelDesc")));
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
                <span>{t("cc.errBoundary.refreshWindow")}</span>
              </button>
            ) : (
              <button type="button" className="vl-error-boundary-btn primary" onClick={this.handleReset}>
                <RotateCcw size={13} aria-hidden="true" />
                <span>{t("cc.errBoundary.retryRecover")}</span>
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
                {t("cc.errBoundary.reloadWindow")}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
