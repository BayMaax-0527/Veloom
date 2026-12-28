import { t as translate } from "@veloom/shared/I18n.js";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import { useCallback, useEffect, useRef, useState } from "react";
import "../styles/vendor/VendorXterm.css";
import { Eraser, RotateCw, Terminal as TerminalIcon } from "lucide-react";
import { useT } from "../app/UseLocale.js";
import { ResponsiveToolbarActions, type ToolbarActionItem } from "./EditorTools.js";

interface RightTerminalTabProps {
  projectRoot: string | null;
  projectName?: string | null;
  active: boolean;
  onTitleChange?: (title: string) => void;
  onRegisterSendAction?: (fn: (() => Promise<boolean> | boolean) | null) => void;
  onSendTerminalOutputToChat?: (prompt: string) => void;
}

function readTerminalTheme() {
  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  const style = getComputedStyle(document.documentElement);
  const bg = style.getPropertyValue("--vl-bg").trim() || (isDark ? "#15171b" : "#ffffff");
  const fg = style.getPropertyValue("--vl-ink").trim() || (isDark ? "#e6e8ec" : "#0f1115");
  const cursor = style.getPropertyValue("--vl-accent").trim() || (isDark ? "#7aaaff" : "#4176e6");
  const selection =
    style.getPropertyValue("--vl-accent-soft").trim() ||
    (isDark ? "rgba(122, 170, 255, 0.28)" : "rgba(65, 118, 230, 0.22)");
  return {
    background: bg,
    foreground: fg,
    cursor,
    cursorAccent: bg,
    selectionBackground: selection,
    black: isDark ? "#2a2e37" : "#1f2328",
    red: isDark ? "#f87171" : "#cf222e",
    green: isDark ? "#4ade80" : "#1a7f37",
    yellow: isDark ? "#fbbf24" : "#9a6700",
    blue: isDark ? "#7aaaff" : "#0969da",
    magenta: isDark ? "#c084fc" : "#8250df",
    cyan: isDark ? "#38bdf8" : "#1b7c83",
    white: isDark ? "#d1d5db" : "#6e7781",
    brightBlack: isDark ? "#6b7280" : "#57606a",
    brightRed: isDark ? "#fca5a5" : "#a40e26",
    brightGreen: isDark ? "#86efac" : "#2da44e",
    brightYellow: isDark ? "#fde68a" : "#bf8700",
    brightBlue: isDark ? "#93c5fd" : "#218bff",
    brightMagenta: isDark ? "#d8b4fe" : "#a475f9",
    brightCyan: isDark ? "#67e8f9" : "#3192aa",
    brightWhite: isDark ? "#f9fafb" : "#24292f",
  };
}

export function RightTerminalTab({
  projectRoot,
  projectName,
  active,
  onTitleChange,
  onRegisterSendAction,
  onSendTerminalOutputToChat,
}: RightTerminalTabProps) {
  const { t } = useT();
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;

  const [shellName, setShellName] = useState("zsh");
  const [exited, setExited] = useState<number | null>(null);
  const [restartToken, setRestartToken] = useState(0);

  const syncSize = useCallback(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    const host = hostRef.current;
    if (!term || !fit || !host || host.clientWidth < 40 || host.clientHeight < 40) return;
    try {
      fit.fit();
      if (sessionIdRef.current) {
        void Promise.resolve(window.veloom.terminal.resize(sessionIdRef.current, term.cols, term.rows)).catch(
          () => {}
        );
      }
    } catch {
      // ignore transient layout measurement
    }
  }, []);

  useEffect(() => {
    if (!projectRoot) return;
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    setExited(null);

    const term = new XTerm({
      fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace',
      fontSize: 12.5,
      lineHeight: 1.4,
      cursorBlink: true,
      scrollback: 3000,
      theme: readTerminalTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;

    const earlyEvents = new Map<
      string,
      Array<{ type: "data"; data: string } | { type: "exit"; exitCode: number }>
    >();
    const applyTerminalEvent = (ev: { type: "data"; data: string } | { type: "exit"; exitCode: number }) => {
      if (ev.type === "data") {
        term.write(ev.data);
      } else if (ev.type === "exit") {
        setExited(ev.exitCode);
        term.writeln(`\r\n${translate("dr.term.exited", { code: ev.exitCode })}`);
      }
    };

    const unsubEvents = window.veloom.terminal.onEvent((ev) => {
      if (disposed) return;
      if (!sessionIdRef.current) {
        const list = earlyEvents.get(ev.id) ?? [];
        list.push(ev);
        earlyEvents.set(ev.id, list);
        return;
      }
      if (ev.id !== sessionIdRef.current) return;
      applyTerminalEvent(ev);
    });
    let eventsReleased = false;
    const releaseEvents = () => {
      if (eventsReleased) return;
      eventsReleased = true;
      unsubEvents();
      earlyEvents.clear();
    };

    const dataDisposable = term.onData((data) => {
      if (sessionIdRef.current) {
        void Promise.resolve(window.veloom.terminal.write(sessionIdRef.current, data)).catch(() => {});
      }
    });

    // Fit first, then start backend PTY
    requestAnimationFrame(() => {
      if (disposed) return;
      try {
        fit.fit();
      } catch {
        // ignore
      }
      const cols = Math.max(40, term.cols || 80);
      const rows = Math.max(10, term.rows || 24);
      void window.veloom.terminal
        .create(projectRoot, cols, rows)
        .then((created) => {
          if (disposed) {
            void Promise.resolve(window.veloom.terminal.kill(created.id)).catch(() => {});
            return;
          }
          sessionIdRef.current = created.id;
          const queued = earlyEvents.get(created.id);
          earlyEvents.clear();
          if (queued) {
            for (const item of queued) applyTerminalEvent(item);
          }
          setShellName(created.shell);
          onTitleChangeRef.current?.(translate("dr.term.title", { shell: created.shell }));
          syncSize();
          term.focus();
        })
        .catch((err) => {
          releaseEvents();
          if (!disposed) {
            setExited(-1);
            term.writeln(
              translate("dr.term.startFailed", { error: err instanceof Error ? err.message : String(err) })
            );
          }
        });
    });

    const ro = new ResizeObserver(() => syncSize());
    ro.observe(host);

    const mo = new MutationObserver(() => {
      if (termRef.current) termRef.current.options.theme = readTerminalTheme();
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    return () => {
      disposed = true;
      ro.disconnect();
      mo.disconnect();
      releaseEvents();
      dataDisposable.dispose();
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid) void Promise.resolve(window.veloom.terminal.kill(sid)).catch(() => {});
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [projectRoot, restartToken, syncSize]);

  useEffect(() => {
    if (active) {
      requestAnimationFrame(() => {
        syncSize();
        termRef.current?.focus();
      });
    }
  }, [active, syncSize]);

  // Register unified left-edge Send-to-AI action: send selected text or recent output tail
  useEffect(() => {
    if (!onRegisterSendAction) return;
    if (active && onSendTerminalOutputToChat) {
      onRegisterSendAction(() => {
        const term = termRef.current;
        if (!term) return false;
        const selected = term.getSelection().trim();
        let output = selected;
        let label = t("dr.term.selectedOutput");
        if (!output) {
          const buf = term.buffer.active;
          const lines: string[] = [];
          for (let i = Math.max(0, buf.length - 60); i < buf.length; i += 1) {
            const line = buf.getLine(i)?.translateToString(true);
            if (line !== undefined) lines.push(line);
          }
          output = lines.join("\n").trim().split("\n").slice(-45).join("\n").trim();
          label = t("dr.term.recentOutput");
        }
        if (!output) return false;
        onSendTerminalOutputToChat(
          t("dr.term.promptOutput", { shell: shellName, label, output: output.slice(0, 6000) })
        );
        return true;
      });
    } else if (active) {
      onRegisterSendAction(null);
    }
    return () => {
      if (active) onRegisterSendAction(null);
    };
  }, [active, shellName, onRegisterSendAction, onSendTerminalOutputToChat, t]);

  const items: ToolbarActionItem[] = [
    {
      id: "clear",
      label: t("dr.term.clear"),
      icon: <Eraser size={13} />,
      priority: 10,
      onSelect: () => {
        termRef.current?.clear();
        termRef.current?.focus();
      },
    },
    {
      id: "restart",
      label: t("dr.term.restart"),
      icon: <RotateCw size={13} />,
      priority: 20,
      onSelect: () => setRestartToken((token) => token + 1),
    },
  ];

  return (
    <div className="dp-root vl-terminal-root" style={{ display: active ? "flex" : "none" }}>
      <header className="rp-subtoolbar" role="toolbar" aria-label={t("dr.term.toolbarAria")}>
        <div className="editor-header-start">
          <span className="vl-capsule-pill vl-capsule-identity editor-identity" title={projectRoot ?? ""}>
            <span className={`vl-term-dot ${exited === null ? "is-live" : "is-exit"}`} />
            <TerminalIcon size={13} />
            <strong className="vl-term-shell">{shellName}</strong>
            {projectName && <span className="vl-capsule-count">{projectName}</span>}
          </span>
        </div>

        <div className="rp-subtoolbar-actions">
          <ResponsiveToolbarActions items={items} menuLabel={t("dr.term.moreActions")} />
        </div>
      </header>

      <div className="dp-body vl-terminal-body">
        {!projectRoot ? (
          <div className="dp-placeholder">{t("dr.term.noProject")}</div>
        ) : (
          <div className="vl-xterm-host" ref={hostRef} onClick={() => termRef.current?.focus()} />
        )}
      </div>
    </div>
  );
}
