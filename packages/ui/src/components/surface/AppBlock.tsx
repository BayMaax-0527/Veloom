import { Code2, Download, PanelRightOpen, Play, Square } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { Button } from "../../primitives/Button.js";
import { getVeloomClient } from "../../services/VeloomClient.js";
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
  location,
}: {
  code: string;
  active: boolean;
  expand?: (title: string) => void;
  prefill?: SurfaceBridge["prefill"];
  location?: SurfaceBridge["location"];
}) {
  const latestPrefill = useRef(prefill);
  latestPrefill.current = prefill;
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
    if (!active) stop();
    return () => {
      version.current++;
    };
  }, [active, stop]);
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
      if (Date.now() - lastRequest.current < 1000 || (data.type === "expand" && !expand)) return;
      lastRequest.current = Date.now();
      if (data.type === "ask" && !prefill) {
        setStatus("当前视图无法填入草稿，请在原回复中操作。");
        return;
      }
      setStatus("");
      setIntent((previous) => previous ?? data);
    };
    const observer = new MutationObserver(() => syncTheme(frame.current?.contentWindow ?? null));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("message", receive);
    return () => {
      cancelAnimationFrame(resize);
      observer.disconnect();
      window.removeEventListener("message", receive);
    };
  }, [url, expand, prefill]);
  const start = async () => {
    const current = ++version.current;
    lastRequest.current = 0;
    setBusy(true);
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
    } else if (intent.type === "ask") {
      const current = version.current;
      if (location?.owner.kind === "loomi") {
        const { owner, slot } = location;
        try {
          const digest = await fingerprint(code);
          const record = await getVeloomClient().surface.state({ owner, slot, digest });
          if (current !== version.current) return;
          if (!record.canShare) {
            setStatus("当前回复仅可在本机使用，未填入草稿。");
            return;
          }
        } catch {
          if (current === version.current) setStatus("无法验证原回复权限，未填入草稿。");
          return;
        }
      }
      const fill = latestPrefill.current;
      if (!fill || fill("离线应用建议的追问：" + intent.text) === false)
        setStatus("当前草稿不可用，请核对所属范围。");
    } else expand?.("离线应用");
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
          <Button size="sm" onClick={stop}>
            <Square size={12} />
            停止
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            disabled={busy || !active || code.length > 262144}
            onClick={() => {
              setSource(false);
              void start();
            }}
          >
            <Play size={13} />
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
          <Code2 size={15} />
        </Button>
        {expand && (
          <Button
            size="sm"
            variant="ghost"
            iconOnly
            aria-label="在右栏打开应用"
            onClick={() => expand("离线应用")}
          >
            <PanelRightOpen size={15} />
          </Button>
        )}
      </div>
      {source && (
        <>
          <pre>
            <code>{code}</code>
          </pre>
          <div className={styles.row}>
            <Button size="sm" onClick={download}>
              <Download size={14} />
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
      {url && active && (
        <iframe
          ref={frame}
          title="应用预览"
          src={url}
          sandbox="allow-scripts"
          hidden={source}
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
