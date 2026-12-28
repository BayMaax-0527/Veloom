import { computeInlineHtmlScale, extractHtmlDocumentTitle } from "@veloom/shared/HtmlPreviewCsp.js";
import { Code2, Download, Image as ImageIcon, PanelRightOpen, Play, Square } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { useT } from "../../app/UseLocale.js";
import { getVeloomClient, tryGetVeloomClient } from "../../services/VeloomClient.js";
import { exportHtmlDocument } from "../CodeFileHtmlActions.js";
import styles from "./AppBlock.module.css";
import { fingerprint } from "./SurfaceDigest.js";
import type { SurfaceBridge } from "./SurfaceSession.js";

const SANDBOX_BIDI_CTRL_RE =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function sanitizeSandboxIntentText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").replace(SANDBOX_BIDI_CTRL_RE, "");
}

const intentSchema = z.strictObject({ type: z.enum(["ask", "copy", "expand"]), text: z.string().max(1500) });
const frameMessage = z.union([
  intentSchema,
  z.strictObject({ type: z.literal("resize"), height: z.number().finite() }),
  z.strictObject({
    type: z.literal("measure"),
    width: z.number().finite(),
    height: z.number().finite(),
  }),
]);

function syncTheme(target: Window | null) {
  const root = document.documentElement;
  const values = getComputedStyle(root);
  const tokens = Object.fromEntries(
    [
      "bg",
      "surface",
      "subtle",
      "hover-solid",
      "ink",
      "muted",
      "border",
      "border-l2",
      "accent",
      "radius-sm",
    ].map((name) => [
      name === "ink" ? "--vl-text" : "--vl-" + name,
      values.getPropertyValue("--vl-" + name).trim(),
    ])
  );
  target?.postMessage(
    { type: "theme", tokens, scheme: root.dataset.theme === "dark" ? "dark" : "light" },
    "*"
  );
}

export default function AppBlock({
  code,
  active,
  expand,
  prefill,
  location,
  draftKey,
  embedded = false,
  rawMode = false,
  fileName,
}: {
  code: string;
  active: boolean;
  expand?: (title: string) => void;
  prefill?: SurfaceBridge["prefill"];
  location?: SurfaceBridge["location"];
  draftKey?: string;
  embedded?: boolean;
  rawMode?: boolean;
  fileName?: string;
}) {
  const { t } = useT();
  const frame = useRef<HTMLIFrameElement>(null);
  const stageBoxRef = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState("");
  const [source, setSource] = useState(false);
  const [busy, setBusy] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const [status, setStatus] = useState("");
  const [intent, setIntent] = useState<z.infer<typeof intentSchema>>();
  const [autoFit, setAutoFit] = useState(true);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number } | null>(null);
  const version = useRef(0);
  const lastRequest = useRef(0);
  const acceptingRef = useRef(false);
  const latest = useRef({ prefill, draftKey, t });
  useEffect(() => {
    latest.current = { prefill, draftKey, t };
  });
  useEffect(() => {
    setIntent(undefined);
  }, [draftKey]);

  const cardTitle = useMemo(() => {
    if (rawMode) {
      return extractHtmlDocumentTitle(code) || fileName || t("ms.app.htmlDocumentTitle");
    }
    return t("ms.app.title");
  }, [rawMode, code, fileName, t]);
  const chromeName = fileName || (rawMode ? "index.html" : "VeloomApp.html");

  const computedScale = useMemo(() => {
    if (embedded || !naturalSize || !stageSize) return 1;
    return computeInlineHtmlScale({
      contentW: naturalSize.width,
      contentH: naturalSize.height,
      stageW: stageSize.width,
      stageH: stageSize.height,
    });
  }, [embedded, naturalSize, stageSize]);
  const appliedScale = embedded || !autoFit ? 1 : computedScale;

  const stop = useCallback(() => {
    version.current++;
    acceptingRef.current = false;
    setUrl("");
    setBusy(false);
    setAccepting(false);
    setIntent(undefined);
    setStatus("");
    setNaturalSize(null);
  }, []);

  useEffect(() => {
    if (active && url && !rawMode) syncTheme(frame.current?.contentWindow ?? null);
  }, [active, url, rawMode]);

  useEffect(() => {
    if (!url || embedded) return;
    frame.current?.contentWindow?.postMessage({ type: "scale", scale: appliedScale }, "*");
  }, [url, embedded, appliedScale]);

  useEffect(() => {
    if (embedded || !url || !stageBoxRef.current || typeof ResizeObserver === "undefined") return;
    const el = stageBoxRef.current;
    const measureBox = () => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w > 0 && h > 0)
        setStageSize((prev) => (prev?.width === w && prev?.height === h ? prev : { width: w, height: h }));
    };
    measureBox();
    const ro = new ResizeObserver(measureBox);
    ro.observe(el);
    return () => ro.disconnect();
  }, [embedded, url]);

  useEffect(
    () => () => {
      version.current++;
    },
    []
  );

  // The sandbox can post its first message as soon as the frame is mounted.
  useLayoutEffect(() => {
    if (!url) return;
    let resize = 0;
    let height = 240;
    const receive = (event: MessageEvent) => {
      if (
        !frame.current?.contentWindow ||
        event.source !== frame.current.contentWindow ||
        event.origin !== "null"
      )
        return;
      const result = frameMessage.safeParse(event.data);
      if (!result.success) return;
      const data = result.data;
      if (data.type === "measure") {
        setNaturalSize({ width: data.width, height: data.height });
        return;
      }
      if (data.type === "resize") {
        if (embedded) {
          height = Math.round(Math.max(120, Math.min(data.height, 640)));
          resize ||= requestAnimationFrame(() => {
            resize = 0;
            if (frame.current) frame.current.height = String(height);
          });
        }
        return;
      }
      if (
        !active ||
        acceptingRef.current ||
        Date.now() - lastRequest.current < 1000 ||
        (data.type === "expand" && !expand)
      )
        return;
      lastRequest.current = Date.now();
      if (data.type === "ask" && !prefill) {
        setStatus(latest.current.t("ms.app.cannotPrefillHere"));
        return;
      }
      setStatus("");
      const sanitizedText = sanitizeSandboxIntentText(data.text);
      setIntent((previous) => previous ?? { ...data, text: sanitizedText });
    };
    const observer = !rawMode
      ? new MutationObserver(() => syncTheme(frame.current?.contentWindow ?? null))
      : null;
    observer?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-palette", "data-accent", "style"],
    });
    window.addEventListener("message", receive);
    return () => {
      cancelAnimationFrame(resize);
      observer?.disconnect();
      window.removeEventListener("message", receive);
    };
  }, [url, active, expand, prefill, embedded, rawMode]);

  const start = async () => {
    const current = ++version.current;
    acceptingRef.current = false;
    setAccepting(false);
    lastRequest.current = 0;
    setBusy(true);
    setIntent(undefined);
    setStatus("");
    try {
      const prepared = await getVeloomClient().surface.app(code, {
        mode: rawMode ? "raw" : "app",
        inlineStage: !embedded,
      });
      if (current !== version.current) return;
      if (!/^veloom-app:\/\/sandbox\/[a-f0-9-]{36}$/.test(prepared)) throw Error();
      setUrl(prepared);
    } catch {
      if (current === version.current) setStatus(latest.current.t("ms.app.loadFailed"));
    } finally {
      if (current === version.current) setBusy(false);
    }
  };

  const accept = async () => {
    if (!intent || acceptingRef.current) return;
    const pending = intent;
    const runVersion = version.current;
    const startDraftKey = latest.current.draftKey;
    if (pending.type === "expand") {
      setIntent(undefined);
      expand?.(cardTitle);
      return;
    }
    acceptingRef.current = true;
    setAccepting(true);
    try {
      if (pending.type === "copy") {
        try {
          await navigator.clipboard.writeText(pending.text);
          if (runVersion === version.current) setStatus(latest.current.t("ms.common.copied"));
        } catch {
          if (runVersion === version.current) setStatus(latest.current.t("ms.app.clipboardFailed"));
        }
        return;
      }
      if (location?.owner.kind === "loomi") {
        const surfaceApi = tryGetVeloomClient()?.surface;
        if (!surfaceApi) {
          if (runVersion === version.current) setStatus(latest.current.t("ms.app.verifyPermissionFailed"));
          return;
        }
        try {
          const digest = await fingerprint(code);
          const record = await surfaceApi.state({ owner: location.owner, slot: location.slot, digest });
          if (runVersion !== version.current || startDraftKey !== latest.current.draftKey) return;
          if (!record.canShare) {
            setStatus(latest.current.t("ms.app.localOnlyNoDraft"));
            return;
          }
        } catch {
          if (runVersion === version.current) setStatus(latest.current.t("ms.app.verifyPermissionFailed"));
          return;
        }
      }
      if (runVersion !== version.current || startDraftKey !== latest.current.draftKey) return;
      const prefillFn = latest.current.prefill;
      if (!prefillFn) {
        setStatus(latest.current.t("ms.app.draftUnavailable"));
        return;
      }
      try {
        const accepted = await prefillFn(
          latest.current.t("ms.app.suggestedFollowUp", { text: pending.text })
        );
        if (runVersion !== version.current) return;
        setStatus(
          accepted === false
            ? latest.current.t("ms.surface.draftNotFilled")
            : latest.current.t("ms.surface.draftFilled")
        );
      } catch {
        if (runVersion === version.current) setStatus(latest.current.t("ms.app.prefillFailed"));
      }
    } finally {
      if (runVersion === version.current) {
        acceptingRef.current = false;
        setAccepting(false);
        setIntent(undefined);
      }
    }
  };

  const download = () => {
    const url = URL.createObjectURL(new Blob([code], { type: "text/html" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = chromeName;
    try {
      a.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };

  const maxLimit = rawMode ? 4 * 1024 * 1024 : 262144;
  const oversized = code.length > maxLimit;

  return (
    <section
      className={styles.app}
      data-veloom-surface="app"
      data-raw-html={rawMode ? "true" : undefined}
      data-embedded={embedded ? "true" : undefined}
      aria-label={cardTitle}
    >
      <header className={styles.head}>
        <span className={styles.icon} aria-hidden="true">
          <Code2 size={15} strokeWidth={1.75} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>{cardTitle}</span>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${styles.tagPurple}`}>{t("ms.app.htmlInteractiveView")}</span>
            <span className={`${styles.tag} ${url ? styles.tagSuccess : styles.tagTeal}`}>
              <span className={styles.statusDot} />
              {url ? t("ms.app.running") : t("ms.app.cspSandbox")}
            </span>
          </div>
        </div>
        <div className={styles.headTools}>
          {!embedded && (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t("ms.app.exportPdf")}
              title={t("ms.app.exportPdf")}
              onClick={() => void exportHtmlDocument(code, cardTitle, "pdf", (msg) => setStatus(msg))}
            >
              <Download size={14} strokeWidth={1.75} />
            </button>
          )}
          {!embedded && (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t("ms.app.exportPng")}
              title={t("ms.app.exportPng")}
              onClick={() => void exportHtmlDocument(code, cardTitle, "png", (msg) => setStatus(msg))}
            >
              <ImageIcon size={14} strokeWidth={1.75} />
            </button>
          )}
          {!embedded && (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t("ms.app.viewSource")}
              title={source ? t("ms.app.backToView") : t("ms.app.viewSource")}
              aria-pressed={source}
              onClick={() => setSource(!source)}
            >
              <Code2 size={14} strokeWidth={1.75} />
            </button>
          )}
          {expand && (
            <button
              type="button"
              className={styles.iconBtn}
              aria-label={t("ms.app.openInRightPane")}
              title={t("ms.app.openInRightPane")}
              onClick={() => expand(cardTitle)}
            >
              <PanelRightOpen size={14} strokeWidth={1.75} />
            </button>
          )}
        </div>
      </header>

      <div className={styles.body}>
        {source && (
          <pre>
            <code>{code}</code>
          </pre>
        )}
        {!source && !url && (
          <div className={styles.stage}>
            <div className={styles.stageChrome}>
              <span>{chromeName}</span>
              <span>{t("ms.app.secureSandbox")}</span>
            </div>
            <div className={styles.stageNotice}>
              {oversized ? t("ms.app.oversizedNotice") : t("ms.app.modelGeneratedNotice")}
            </div>
          </div>
        )}
        {url && (
          <div className={styles.stage} hidden={source || !active}>
            <div className={styles.stageChrome}>
              <span>{chromeName}</span>
              <div className={styles.stageChromeRight}>
                {!embedded && (
                  <button
                    type="button"
                    className={styles.scaleToggle}
                    title={t("ms.app.scaleToggleTitle")}
                    aria-pressed={autoFit}
                    onClick={() => setAutoFit((v) => !v)}
                  >
                    {autoFit
                      ? t("ms.app.scaleAuto", { percent: Math.round(appliedScale * 100) })
                      : t("ms.app.scaleOriginal")}
                  </button>
                )}
                <span>{t("ms.app.runningIsolated")}</span>
              </div>
            </div>
            <div ref={stageBoxRef} className={embedded ? styles.stageFrameFluid : styles.stageFrameFixed}>
              <iframe
                key={url}
                ref={frame}
                title={t("ms.app.previewTitle")}
                src={url}
                sandbox="allow-scripts allow-forms"
                hidden={source || !active}
                height={embedded ? "240" : undefined}
                referrerPolicy="no-referrer"
                onLoad={() => {
                  if (!rawMode) syncTheme(frame.current?.contentWindow ?? null);
                  if (!embedded && appliedScale !== 1) {
                    frame.current?.contentWindow?.postMessage({ type: "scale", scale: appliedScale }, "*");
                  }
                }}
              />
            </div>
          </div>
        )}
        {intent && (
          <div className={styles.request} data-sandbox-origin="veloom-app">
            <div className={styles.metaRow}>
              <span className={styles.requestTitle}>{t("ms.app.requestTitle")}</span>
              <span className={`${styles.tag} ${styles.tagTeal}`}>{t("ms.app.cspSandbox")}</span>
            </div>
            <div className={styles.requestBody}>{intent.text}</div>
            <div className={styles.requestActions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={accepting}
                onClick={() => void accept()}
              >
                {intent.type === "ask"
                  ? t("ms.app.fillDraft")
                  : intent.type === "copy"
                    ? t("ms.app.copyToClipboard")
                    : t("ms.app.openRightPane")}
              </button>
              <button
                type="button"
                className={styles.btn}
                disabled={accepting}
                onClick={() => setIntent(undefined)}
              >
                {t("ms.common.ignore")}
              </button>
            </div>
          </div>
        )}
      </div>

      <footer className={styles.foot}>
        <div className={styles.footLeft}>
          {source ? (
            <>
              <button type="button" className={`${styles.btn} ${styles.btnSoft}`} onClick={download}>
                <Download size={13} strokeWidth={1.75} />
                {t("ms.app.downloadHtml")}
              </button>
              <span className={styles.footHint}>{t("ms.app.externalSandboxWarn")}</span>
            </>
          ) : (
            <small role="status" className={styles.footHint}>
              {status || (url ? t("ms.app.sandboxOfflineHint") : t("ms.app.onDemandHint"))}
            </small>
          )}
        </div>
        <div className={styles.footRight}>
          {url ? (
            <button type="button" className={`${styles.btn} ${styles.btnSoft}`} onClick={stop}>
              <Square size={11} strokeWidth={1.75} />
              {t("ms.common.stop")}
            </button>
          ) : (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={busy || !active || oversized}
              onClick={() => {
                setSource(false);
                void start();
              }}
            >
              <Play size={12} strokeWidth={1.75} />
              {t("ms.app.run")}
            </button>
          )}
        </div>
      </footer>
    </section>
  );
}
