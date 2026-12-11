import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronRight,
  Expand,
  Layers,
  MessageSquare,
  PanelRightOpen,
  Plus,
  Search,
  SlidersHorizontal,
} from "lucide-react";
import type {
  ProviderConfigState,
  ProviderId,
  ProviderInfo,
  SessionRecord,
} from "../../../shared/src/Types.js";
import { thoughtLevelsForModel } from "../../../shared/src/CoreTypes.js";
import { ProviderBrandIcon } from "./ProviderBrandIcon.js";

interface QuickConversationOptionsProps {
  sessions: SessionRecord[];
  activeSessionId: string | null;
  providers: ProviderInfo[];
  providerId: ProviderId;
  config: ProviderConfigState | null;
  selectedModelId: string | null;
  selectedThoughtLevel: string | null;
  loomReferenceEnabled: boolean;
  hasTranscript: boolean;
  disabled?: boolean;
  onSelectSession: (sessionId: string) => void;
  onCreateNewSession: () => void;
  onSelectProvider: (id: ProviderId) => void;
  onSelectModel: (modelId: string) => void;
  onSelectThoughtLevel: (level: string) => void;
  onToggleLoomReference: () => void;
  onOpenTranscript: () => void;
  onOpenFullChat: () => void;
}

type SubView = "root" | "sessions" | "engine";

/**
 * Compact options popover for the bottom-right quick conversation bar,
 * aligned with EverCalc final QuickConversationOptions.jsx.
 */
export function QuickConversationOptions({
  sessions,
  activeSessionId,
  providers,
  providerId,
  config,
  selectedModelId,
  selectedThoughtLevel,
  loomReferenceEnabled,
  hasTranscript,
  disabled = false,
  onSelectSession,
  onCreateNewSession,
  onSelectProvider,
  onSelectModel,
  onSelectThoughtLevel,
  onToggleLoomReference,
  onOpenTranscript,
  onOpenFullChat,
}: QuickConversationOptionsProps) {
  const [open, setOpen] = useState(false);
  const [subView, setSubView] = useState<SubView>("root");
  const [sessionQuery, setSessionQuery] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setSubView("root");
      setSessionQuery("");
      return;
    }
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        if (subView !== "root") setSubView("root");
        else setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, subView]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === providerId) ?? null,
    [providers, providerId]
  );

  const activeModelLabel = useMemo(() => {
    const models = config?.models ?? [];
    const found = models.find((m) => m.value === (selectedModelId || config?.currentModelId));
    return found?.name ?? activeProvider?.label ?? providerId;
  }, [config, selectedModelId, activeProvider, providerId]);
  const thoughtLevels = thoughtLevelsForModel(config, selectedModelId);

  const filteredSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase();
    const list = sessions.filter((s) => !s.archived);
    if (!q) return list.slice(0, 16);
    return list.filter((s) => (s.title || "新对话").toLowerCase().includes(q)).slice(0, 16);
  }, [sessions, sessionQuery]);

  const readyProviders = useMemo(() => providers.filter((p) => p.ready || p.id === providerId), [providers, providerId]);

  return (
    <div className="vl-quick-opts-wrap" ref={rootRef}>
      <button
        type="button"
        className={`vl-quick-bar-icon-btn${open ? " is-active" : ""}`}
        title="对话选项与切换"
        aria-label="对话选项"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        <SlidersHorizontal size={15} />
      </button>

      {open && (
        <div className="vl-quick-opts-menu" role="menu" aria-label="快捷对话选项">
          {subView === "root" && (
            <>
              <button
                type="button"
                role="menuitem"
                className="vl-quick-opts-item"
                onClick={() => setSubView("sessions")}
              >
                <MessageSquare size={14} />
                <span className="vl-quick-opts-label">当前对话</span>
                <span className="vl-quick-opts-value">{activeSession?.title || "新对话"}</span>
                <ChevronRight size={13} className="vl-quick-opts-arrow" />
              </button>

              <button
                type="button"
                role="menuitem"
                className="vl-quick-opts-item"
                onClick={() => setSubView("engine")}
              >
                <ProviderBrandIcon
                  provider={activeProvider}
                  modelId={selectedModelId || config?.currentModelId || null}
                  size={14}
                  className="vl-engine-brand"
                />
                <span className="vl-quick-opts-label">模型与引擎</span>
                <span className="vl-quick-opts-value">{activeModelLabel}</span>
                <ChevronRight size={13} className="vl-quick-opts-arrow" />
              </button>

              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={loomReferenceEnabled}
                className="vl-quick-opts-item"
                onClick={onToggleLoomReference}
              >
                <Layers size={14} />
                <span className="vl-quick-opts-label">脉络</span>
                <span className="vl-quick-opts-value">{loomReferenceEnabled ? "已开启" : "已关闭"}</span>
                {loomReferenceEnabled && <Check size={13} className="vl-quick-opts-check" />}
              </button>

              <div className="vl-quick-opts-sep" />

              {hasTranscript && (
                <button
                  type="button"
                  role="menuitem"
                  className="vl-quick-opts-item"
                  onClick={() => {
                    setOpen(false);
                    onOpenTranscript();
                  }}
                >
                  <PanelRightOpen size={14} />
                  <span className="vl-quick-opts-label">展开对话记录</span>
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                className="vl-quick-opts-item"
                onClick={() => {
                  setOpen(false);
                  onOpenFullChat();
                }}
              >
                <Expand size={14} />
                <span className="vl-quick-opts-label">在完整对话中打开</span>
              </button>
            </>
          )}

          {subView === "sessions" && (
            <>
              <div className="vl-quick-opts-subhead">
                <button type="button" className="vl-quick-opts-back" onClick={() => setSubView("root")}>
                  返回
                </button>
                <span>切换对话</span>
              </div>
              {sessions.length > 5 && (
                <div className="vl-quick-opts-search">
                  <Search size={12} />
                  <input
                    type="text"
                    value={sessionQuery}
                    placeholder="搜索对话…"
                    onChange={(e) => setSessionQuery(e.target.value)}
                    autoFocus
                  />
                </div>
              )}
              <button
                type="button"
                role="menuitem"
                className="vl-quick-opts-item is-accent"
                onClick={() => {
                  setOpen(false);
                  onCreateNewSession();
                }}
              >
                <Plus size={14} />
                <span className="vl-quick-opts-label">新建快捷对话</span>
              </button>
              <div className="vl-quick-opts-sep" />
              <div className="vl-quick-opts-scroll">
                {filteredSessions.length === 0 ? (
                  <div className="vl-quick-opts-empty">暂无匹配的对话</div>
                ) : (
                  filteredSessions.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={s.id === activeSessionId}
                      className={`vl-quick-opts-item${s.id === activeSessionId ? " is-selected" : ""}`}
                      onClick={() => {
                        setOpen(false);
                        onSelectSession(s.id);
                      }}
                    >
                      <span className="vl-quick-opts-label">{s.title || "未命名对话"}</span>
                      {s.id === activeSessionId && <Check size={13} className="vl-quick-opts-check" />}
                    </button>
                  ))
                )}
              </div>
            </>
          )}

          {subView === "engine" && (
            <>
              <div className="vl-quick-opts-subhead">
                <button type="button" className="vl-quick-opts-back" onClick={() => setSubView("root")}>
                  返回
                </button>
                <span>引擎与模型</span>
              </div>
              <div className="vl-quick-opts-scroll">
                <div className="vl-quick-opts-group">引擎</div>
                {readyProviders.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={p.id === providerId}
                    className={`vl-quick-opts-item${p.id === providerId ? " is-selected" : ""}`}
                    onClick={() => onSelectProvider(p.id)}
                  >
                    <ProviderBrandIcon
                      provider={p}
                      modelId={p.kind === "api" ? p.cliVersion : null}
                      size={14}
                      className="vl-engine-brand"
                    />
                    <span className="vl-quick-opts-label">{p.label}</span>
                    {p.id === providerId && <Check size={13} className="vl-quick-opts-check" />}
                  </button>
                ))}
                {(config?.models?.length ?? 0) > 0 && (
                  <>
                    <div className="vl-quick-opts-group">模型</div>
                    {(config?.models ?? []).map((m) => {
                      const active = (selectedModelId || config?.currentModelId) === m.value;
                      return (
                        <button
                          key={m.value}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className={`vl-quick-opts-item${active ? " is-selected" : ""}`}
                          onClick={() => {
                            onSelectModel(m.value);
                            setOpen(false);
                          }}
                        >
                          <span className="vl-quick-opts-label">{m.name}</span>
                          {active && <Check size={13} className="vl-quick-opts-check" />}
                        </button>
                      );
                    })}
                  </>
                )}
                {thoughtLevels.length > 0 && (
                  <>
                    <div className="vl-quick-opts-group">推理深度</div>
                    {thoughtLevels.map((t) => {
                      const active = (selectedThoughtLevel || config?.currentThoughtLevel) === t.value;
                      return (
                        <button
                          key={t.value}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className={`vl-quick-opts-item${active ? " is-selected" : ""}`}
                          onClick={() => {
                            onSelectThoughtLevel(t.value);
                            setOpen(false);
                          }}
                        >
                          <span className="vl-quick-opts-label">{t.name}</span>
                          {active && <Check size={13} className="vl-quick-opts-check" />}
                        </button>
                      );
                    })}
                  </>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
