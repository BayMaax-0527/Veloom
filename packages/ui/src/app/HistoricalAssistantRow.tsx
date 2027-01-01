import { getRenderableBlocks } from "@veloom/shared/Timeline.js";
import type {
  MessageRecord,
  ModelRetryExecuteRequest,
  SearchLocation,
  SessionRecord,
} from "@veloom/shared/Types.js";
import type React from "react";
import { memo, useCallback, useMemo } from "react";
import { MessageTimeline } from "../components/MessageTimeline.js";
import { ModelRetryMenu } from "../components/ModelRetryMenu.js";
import type { PreviewArtifact } from "../components/RightWorkbenchTypes.js";
import type { SurfaceBridge } from "../components/surface/SurfaceSession.js";

export interface HistoricalRowHandlers {
  onOpenLocalFile: (filePath: string, line?: number, location?: SearchLocation) => void;
  onOpenWebUrl: (url: string) => void;
  onOpenInSpace: (filePath: string) => void;
  onPreviewArtifact: PreviewArtifact;
  onPreviewMessageImage: (img: { src: string; alt: string }) => void;
  onForkFromMessage?: (messageId: string) => void;
  onRegenerate: (messageId: string) => void;
  onRetryWithModel?: (req: ModelRetryExecuteRequest) => Promise<boolean>;
  onExportMessageToSpace: (messageId: string) => void;
  onDistillToLoom: (content: string, title: string) => void;
  onOpenLoomDoc?: (docId: string) => void;
  onCreateTodoFromMessage?: (content: string, title: string, domainScope: "work" | "personal") => void;
  sessionTitleFallback: string;
}

export interface HistoricalAssistantRowProps {
  message: MessageRecord;
  isSearchTarget: boolean;
  isLatest: boolean;
  isStreaming: boolean;
  activeSession: SessionRecord | null;
  projectRoot: string | null;
  providerLabel: string;
  loomEnabled: boolean;
  surfaceBase?: SurfaceBridge;
  handlersRef: React.MutableRefObject<HistoricalRowHandlers>;
}

export const HistoricalAssistantRow = memo(function HistoricalAssistantRow({
  message: m,
  isSearchTarget,
  isLatest,
  isStreaming,
  activeSession,
  projectRoot,
  providerLabel,
  loomEnabled,
  surfaceBase,
  handlersRef,
}: HistoricalAssistantRowProps) {
  const blocks = useMemo(() => getRenderableBlocks(m), [m]);
  const quotable = useMemo(
    () =>
      m.role === "assistant" && m.sessionId === activeSession?.id
        ? { sessionId: m.sessionId, messageId: m.id, title: providerLabel }
        : undefined,
    [m.role, m.sessionId, m.id, activeSession?.id, providerLabel]
  );
  const surface = useMemo(
    () =>
      m.role === "assistant" && m.sessionId === activeSession?.id
        ? { ...surfaceBase, messageId: m.id, sessionId: m.sessionId }
        : undefined,
    [m.role, m.sessionId, m.id, activeSession?.id, surfaceBase]
  );
  const h = handlersRef.current;
  const onOpenLocalFile = useCallback(
    (fp: string, line?: number, loc?: SearchLocation) => handlersRef.current.onOpenLocalFile(fp, line, loc),
    [handlersRef]
  );
  const onOpenWebUrl = useCallback((u: string) => handlersRef.current.onOpenWebUrl(u), [handlersRef]);
  const onOpenInSpace = useCallback((fp: string) => handlersRef.current.onOpenInSpace(fp), [handlersRef]);
  const onPreviewArtifact = useCallback<PreviewArtifact>(
    (kind, content, title, location) => handlersRef.current.onPreviewArtifact(kind, content, title, location),
    [handlersRef]
  );
  const onPreviewImage = useCallback(
    (img: { src: string; alt: string }) => handlersRef.current.onPreviewMessageImage(img),
    [handlersRef]
  );
  const onOpenLoomDoc = useCallback(
    (docId: string) => handlersRef.current.onOpenLoomDoc?.(docId),
    [handlersRef]
  );
  const onFork = useCallback(() => handlersRef.current.onForkFromMessage?.(m.id), [handlersRef, m.id]);
  const onRegen = useCallback(() => handlersRef.current.onRegenerate(m.id), [handlersRef, m.id]);
  const onExport = useCallback(() => handlersRef.current.onExportMessageToSpace(m.id), [handlersRef, m.id]);
  const onDistill = useCallback(
    () => handlersRef.current.onDistillToLoom(m.content, handlersRef.current.sessionTitleFallback),
    [handlersRef, m.content]
  );
  const onTodo = useCallback(
    (domainScope: "work" | "personal") =>
      handlersRef.current.onCreateTodoFromMessage?.(
        m.content,
        handlersRef.current.sessionTitleFallback,
        domainScope
      ),
    [handlersRef, m.content]
  );
  const onRetry = useCallback<NonNullable<HistoricalRowHandlers["onRetryWithModel"]>>(
    async (req) => (handlersRef.current.onRetryWithModel ? handlersRef.current.onRetryWithModel(req) : false),
    [handlersRef]
  );

  return (
    <div
      className="msg-row"
      data-message-id={m.id}
      data-search-target={isSearchTarget || undefined}
      tabIndex={-1}
    >
      <MessageTimeline
        blocks={blocks}
        quotable={quotable}
        surface={surface}
        providerLabel={providerLabel}
        createdAt={m.createdAt}
        isLatest={isLatest}
        projectRoot={projectRoot}
        onOpenLocalFile={onOpenLocalFile}
        onOpenWebUrl={onOpenWebUrl}
        onOpenInSpace={onOpenInSpace}
        onPreviewArtifact={onPreviewArtifact}
        onPreviewImage={onPreviewImage}
        onForkFromMessage={!isStreaming && h.onForkFromMessage ? onFork : undefined}
        onRegenerate={!isStreaming && m.role === "assistant" ? onRegen : undefined}
        retryModelSlot={
          !isStreaming && m.role === "assistant" && activeSession && h.onRetryWithModel ? (
            <ModelRetryMenu
              sessionId={activeSession.id}
              messageId={m.id}
              currentProviderId={m.providerId ?? activeSession.providerId}
              currentModelId={activeSession.modelId}
              disabled={isStreaming}
              onRetryWithModel={onRetry}
            />
          ) : undefined
        }
        onExportToSpace={!isStreaming && m.role === "assistant" ? onExport : undefined}
        onDistillToLoom={loomEnabled && !isStreaming && m.role === "assistant" ? onDistill : undefined}
        onOpenLoomDoc={h.onOpenLoomDoc ? onOpenLoomDoc : undefined}
        onCreateTodo={
          !isStreaming && m.role === "assistant" && h.onCreateTodoFromMessage ? onTodo : undefined
        }
      />
    </div>
  );
});
