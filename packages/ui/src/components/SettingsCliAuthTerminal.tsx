import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import { Terminal as TerminalIcon } from "lucide-react";
import { useEffect, useRef } from "react";
import { useT } from "../app/UseLocale.js";
import "../styles/vendor/VendorXterm.css";
import styles from "./SettingsCliAuthTerminal.module.css";

interface SettingsCliAuthTerminalChunk {
  id: number;
  data: string;
}

interface SettingsCliAuthTerminalProps {
  chunks: readonly SettingsCliAuthTerminalChunk[];
  active: boolean;
  onData: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
}

function readEmbeddedTerminalTheme() {
  const style = getComputedStyle(document.documentElement);
  const bg = style.getPropertyValue("--vl-code-bg").trim() || style.getPropertyValue("--vl-bg").trim();
  const fg = style.getPropertyValue("--vl-ink").trim();
  const cursor = style.getPropertyValue("--vl-accent").trim();
  const selection = style.getPropertyValue("--vl-accent-soft").trim();
  return {
    ...(bg ? { background: bg, cursorAccent: bg } : {}),
    ...(fg ? { foreground: fg } : {}),
    ...(cursor ? { cursor } : {}),
    ...(selection ? { selectionBackground: selection } : {}),
  };
}

export default function SettingsCliAuthTerminal({
  chunks,
  active,
  onData,
  onResize,
}: SettingsCliAuthTerminalProps) {
  const { t } = useT();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const lastWrittenIdRef = useRef(0);
  const onDataRef = useRef(onData);
  const onResizeRef = useRef(onResize);
  onDataRef.current = onData;
  onResizeRef.current = onResize;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const term = new XTerm({
      fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, Consolas, monospace',
      fontSize: 12,
      lineHeight: 1.35,
      cursorBlink: true,
      scrollback: 1500,
      theme: readEmbeddedTerminalTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    lastWrittenIdRef.current = 0;

    const syncSize = () => {
      if (host.clientWidth < 40 || host.clientHeight < 40) return;
      try {
        fit.fit();
        onResizeRef.current(Math.max(20, term.cols || 80), Math.max(5, term.rows || 18));
      } catch {
        // ignore transient layout measurement
      }
    };

    const dataDisposable = term.onData((data) => {
      onDataRef.current(data);
    });

    const raf = requestAnimationFrame(() => {
      syncSize();
      term.focus();
    });

    const resizeObserver = new ResizeObserver(() => {
      syncSize();
    });
    resizeObserver.observe(host);

    const themeObserver = new MutationObserver(() => {
      term.options.theme = readEmbeddedTerminalTheme();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    return () => {
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      themeObserver.disconnect();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastWrittenIdRef.current = 0;
    };
  }, []);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (chunks.length === 0) {
      if (lastWrittenIdRef.current > 0) {
        term.reset();
        lastWrittenIdRef.current = 0;
      }
      return;
    }
    const lastChunk = chunks[chunks.length - 1];
    if (lastChunk && lastChunk.id < lastWrittenIdRef.current) {
      term.reset();
      lastWrittenIdRef.current = 0;
    }
    for (const chunk of chunks) {
      if (chunk.id <= lastWrittenIdRef.current) continue;
      if (chunk.data) term.write(chunk.data);
      lastWrittenIdRef.current = chunk.id;
    }
  }, [chunks]);

  useEffect(() => {
    if (active) {
      termRef.current?.focus();
    }
  }, [active]);

  return (
    <div className={styles.wrap}>
      <div className={styles.bar}>
        <span className={styles.barLabel}>
          <TerminalIcon size={12} />
          <span>{active ? t("sp.cliAuth.termActive") : t("sp.cliAuth.termEnded")}</span>
        </span>
      </div>
      <div ref={hostRef} className={styles.viewport} />
    </div>
  );
}
