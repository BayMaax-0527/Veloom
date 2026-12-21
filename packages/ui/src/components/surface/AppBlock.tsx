import { Code2, Download, PanelRightOpen, Play, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Button } from "../../primitives/Button.js";
import { getVeloomClient } from "../../services/VeloomClient.js";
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
    ["bg", "surface", "ink", "muted", "border", "accent", "radius-sm"].map((name) => [
      name === "ink" ? "--vl-text" : "--vl-" + name,
      values.getPropertyValue("--vl-" + name),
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
}: {
  code: string;
  active: boolean;
  expand?: (title: string) => void;
  prefill?: (text: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [url, setUrl] = useState("");
  const [source, setSource] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [intent, setIntent] = useState<z.infer<typeof intentSchema>>();
  const version = useRef(0);
  const lastRequest = useRef(0);
  const stop = useCallback(() => {
    version.current++;
    setUrl("");
    setBusy(false);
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
        Date.now() - lastRequest.current < 1000 ||
        (data.type === "expand" && !expand) ||
        (data.type === "ask" && !prefill)
      )
        return;
      lastRequest.current = Date.now();
      setIntent(data);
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
    if (!intent) return;
    setIntent(undefined);
    if (intent.type === "copy") {
      try {
        await navigator.clipboard.writeText(intent.text);
        setStatus("已复制");
      } catch {
        setStatus("无法写入剪贴板");
      }
    } else if (intent.type === "ask") prefill?.("离线应用建议的追问：" + intent.text);
    else expand?.("离线应用");
  };
  const download = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([code], { type: "text/html" }));
    a.download = "VeloomApp.html";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <section className={styles.app} data-veloom-surface="app" aria-label="离线应用">
      <div className={styles.row}>
        <strong>离线应用</strong>
        {url ? (
          <Button size="sm" variant="secondary" onClick={stop}>
            <Square size={12} strokeWidth={1.75} />
            停止
          </Button>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            disabled={busy || !active || code.length > 262144}
            onClick={() => {
              setSource(false);
              void start();
            }}
          >
            <Play size={13} strokeWidth={1.75} />
            运行
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          iconOnly
          aria-label="查看应用源码"
          aria-pressed={source}
          onClick={() => setSource(!source)}
        >
          <Code2 size={15} strokeWidth={1.75} />
        </Button>
        {expand && (
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            aria-label="在右栏打开应用"
            onClick={() => expand("离线应用")}
          >
            <PanelRightOpen size={15} strokeWidth={1.75} />
          </Button>
        )}
      </div>
      {source && (
        <>
          <pre>
            <code>{code}</code>
          </pre>
          <div className={styles.row}>
            <Button size="sm" variant="secondary" onClick={download}>
              <Download size={14} strokeWidth={1.75} />
              下载 HTML
            </Button>
            在外部打开将脱离本机沙箱
          </div>
        </>
      )}
      {!source && !url && (
        <small>
          {code.length > 262144
            ? "内容超过大小限制，请查看源码"
            : "由模型生成，点击后在隔离页面中执行。请勿输入敏感信息。"}
        </small>
      )}
      {url && (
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
      )}
      {intent && (
        <div className={styles.request}>
          <strong>应用请求</strong>
          <div>{intent.text}</div>
          <div className={styles.row}>
            <Button size="sm" onClick={() => void accept()}>
              {intent.type === "ask" ? "填入草稿" : intent.type === "copy" ? "复制到剪贴板" : "在右栏打开"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setIntent(undefined)}>
              忽略
            </Button>
          </div>
        </div>
      )}
      {status && <small role="status">{status}</small>}
    </section>
  );
}
