import { Code2, Download, PanelRightOpen, Play, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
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
  const latest = useRef({ prefill, draftKey });
  useEffect(() => {
    latest.current = { prefill, draftKey };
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
  useEffect(() => {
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
        setStatus("当前视图无法填入草稿，请在原回复中操作。");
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
      if (current === version.current) setStatus("无法加载离线应用，请查看源码。");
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
      expand?.("离线应用");
      return;
    }
    acceptingRef.current = true;
    setAccepting(true);
    try {
      if (pending.type === "copy") {
        try {
          await navigator.clipboard.writeText(pending.text);
          if (runVersion === version.current) setStatus("已复制");
        } catch {
          if (runVersion === version.current) setStatus("无法写入剪贴板");
        }
        return;
      }
      if (location?.owner.kind === "loomi") {
        const surfaceApi = tryGetVeloomClient()?.surface;
        if (!surfaceApi) {
          if (runVersion === version.current) setStatus("无法验证原回复权限，未填入草稿。");
          return;
        }
        try {
          const digest = await fingerprint(code);
          const record = await surfaceApi.state({ owner: location.owner, slot: location.slot, digest });
          if (runVersion !== version.current || startDraftKey !== latest.current.draftKey) return;
          if (!record.canShare) {
            setStatus("当前应用仅可在本机使用，未填入草稿。");
            return;
          }
        } catch {
          if (runVersion === version.current) setStatus("无法验证原回复权限，未填入草稿。");
          return;
        }
      }
      if (runVersion !== version.current || startDraftKey !== latest.current.draftKey) return;
      const prefillFn = latest.current.prefill;
      if (!prefillFn) {
        setStatus("当前草稿不可用，请核对所属范围。");
        return;
      }
      try {
        const accepted = await prefillFn("离线应用建议的追问：" + pending.text);
        if (runVersion !== version.current) return;
        setStatus(accepted === false ? "未填入，请核对当前草稿范围" : "已填入草稿，可编辑后发送");
      } catch {
        if (runVersion === version.current) setStatus("未能填入草稿");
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
      aria-label="离线应用"
    >
      <header className={styles.head}>
        <span className={styles.icon} aria-hidden="true">
          <Code2 size={15} strokeWidth={1.75} />
        </span>
        <div className={styles.headMain}>
          <span className={styles.title}>离线应用</span>
          <div className={styles.metaRow}>
            <span className={`${styles.tag} ${styles.tagPurple}`}>HTML 交互视图</span>
            <span className={`${styles.tag} ${url ? styles.tagSuccess : styles.tagTeal}`}>
              <span className={styles.statusDot} />
              {url ? "运行中" : "CSP 沙箱隔离"}
            </span>
          </div>
        </div>
        {(!embedded || expand) && (
          <div className={styles.headTools}>
            {!embedded && (
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="查看应用源码"
                title={source ? "返回视图" : "查看应用源码"}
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
                aria-label="在右栏打开应用"
                title="在右栏打开应用"
                onClick={() => expand("离线应用")}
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
              <span>安全沙箱</span>
            </div>
            <div className={styles.stageNotice}>
              {oversized
                ? "内容超过大小限制，请查看源码"
                : "由模型生成，点击后在隔离页面中执行。请勿输入敏感信息。"}
            </div>
          </div>
        )}
        {url && (
          <div className={styles.stage} hidden={source || !active}>
            <div className={styles.stageChrome}>
              <span>VeloomApp.html</span>
              <span>隔离运行中</span>
            </div>
            <iframe
              ref={frame}
              title="应用预览"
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
            <span className={styles.requestTitle}>应用请求</span>
            <div className={styles.requestBody}>{intent.text}</div>
            <div className={styles.requestActions}>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={accepting}
                onClick={() => void accept()}
              >
                {intent.type === "ask" ? "填入草稿" : intent.type === "copy" ? "复制到剪贴板" : "在右栏打开"}
              </button>
              <button
                type="button"
                className={styles.btn}
                disabled={accepting}
                onClick={() => setIntent(undefined)}
              >
                忽略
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
                下载 HTML
              </button>
              <span className={styles.footHint}>在外部打开将脱离本机沙箱</span>
            </>
          ) : (
            <small role="status" className={styles.footHint}>
              {status ||
                (url ? "仅在离线沙箱内执行，无法访问网络或本地文件" : "按需启动，未点击前不执行脚本")}
            </small>
          )}
        </div>
        <div className={styles.footRight}>
          {url ? (
            <button type="button" className={`${styles.btn} ${styles.btnSoft}`} onClick={stop}>
              <Square size={11} strokeWidth={1.75} />
              停止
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
              运行
            </button>
          )}
        </div>
      </footer>
    </section>
  );
}
