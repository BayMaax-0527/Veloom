import { Code2, Download, PanelRightOpen, Play, Square } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { useT } from "../../app/UseLocale.js";
import { getVeloomClient, tryGetVeloomClient } from "../../services/VeloomClient.js";
import type { SurfaceBridge } from "./SurfaceSession.js";
import { fingerprint } from "./SurfaceDigest.js";
import styles from "./AppBlock.module.css";

const intentSchema = z.strictObject({ type: z.enum(["ask", "copy", "expand"]), text: z.string().max(1500) });
const frameMessage = z.union([
  intentSchema,
  z.strictObject({ type: z.literal("resize"), height: z.number().finite() }),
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
}: {
  code: string;
  active: boolean;
  expand?: (title: string) => void;
  prefill?: SurfaceBridge["prefill"];
  location?: SurfaceBridge["location"];
  draftKey?: string;
  embedded?: boolean;
}) {
  const { t } = useT();
  const frame = useRef<HTMLIFrameElement>(null);
  const [url, setUrl] = useState("");
  const [source, setSource] = useState(false);
  const [busy, setBusy] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const [status, setStatus] = useState("");
  const [intent, setIntent] = useState<z.infer<typeof intentSchema>>();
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
  const stop = useCallback(() => {
    version.current++;
    acceptingRef.current = false;
    setUrl("");
    setBusy(false);
    setAccepting(false);
    setIntent(undefined);
    setStatus("");
  }, []);
  useEffect(() => {
    if (active && url) syncTheme(frame.current?.contentWindow ?? null);
  }, [active, url]);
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
      if (data.type === "resize") {
        height = Math.round(Math.max(120, Math.min(data.height, 640)));
        resize ||= requestAnimationFrame(() => {
          resize = 0;
          if (frame.current) frame.current.height = String(height);
        });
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
      setIntent((previous) => previous ?? data);
    };
    const observer = new MutationObserver(() => syncTheme(frame.current?.contentWindow ?? null));
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-palette", "data-accent", "style"],
    });
    window.addEventListener("message", receive);
    return () => {
      cancelAnimationFrame(resize);
      observer.disconnect();
      window.removeEventListener("message", receive);
    };
  }, [url, active, expand, prefill]);
  const start = async () => {
    const current = ++version.current;
    lastRequest.current = 0;
    setBusy(true);
    setIntent(undefined);
    setStatus("");
    try {
      const prepared = await getVeloomClient().surface.app(code);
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
      expand?.(latest.current.t("ms.app.title"));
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
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([code], { type: "text/html" }));
    a.download = "VeloomApp.html";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const oversized = code.length > 262144;

  return (
    <section
      className={styles.app}
      data-veloom-surface="app"
      data-embedded={embedded ? "true" : undefined}
      aria-label={t("ms.app.title")}
    >
      <header className={styles.head}>
        <span className={styles.icon} aria-hidden="true">
          <Code2 size={15} strokeWidth={1.75} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>{t("ms.app.title")}</span>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${styles.tagPurple}`}>{t("ms.app.htmlInteractiveView")}</span>
            <span className={`${styles.tag} ${url ? styles.tagSuccess : styles.tagTeal}`}>
              <span className={styles.statusDot} />
              {url ? t("ms.app.running") : t("ms.app.cspSandbox")}
            </span>
          </div>
        </div>
        {(!embedded || expand) && (
          <div className={styles.headTools}>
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
                onClick={() => expand(t("ms.app.title"))}
              >
                <PanelRightOpen size={14} strokeWidth={1.75} />
              </button>
            )}
          </div>
        )}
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
              <span>VeloomApp.html</span>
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
              <span>VeloomApp.html</span>
              <span>{t("ms.app.runningIsolated")}</span>
            </div>
            <iframe
              ref={frame}
              title={t("ms.app.previewTitle")}
              src={url}
              sandbox="allow-scripts"
              hidden={source || !active}
              height="240"
              referrerPolicy="no-referrer"
              onLoad={() => syncTheme(frame.current?.contentWindow ?? null)}
            />
          </div>
        )}
        {intent && (
          <div className={styles.request}>
            <span className={styles.requestTitle}>{t("ms.app.requestTitle")}</span>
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
