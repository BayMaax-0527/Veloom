import type { BrowserSnapshotElement } from "@veloom/shared/BrowserBridgeTypes.js";
import type { WebContents } from "electron";
import {
  buildCompactAxSnapshot,
  classifyHighRiskBrowserAction,
  type RawCdpAxNode,
} from "./BrowserBridgePolicy.js";

export interface ManagedGuestRecord {
  webContents: WebContents;
  partition: string;
  attached: boolean;
  dispatchingCdpInput: boolean;
  refMap: Map<string, BrowserSnapshotElement>;
  snapshotUrl: string;
  consoleErrors: string[];
  recentDownloads: string[];
}

const EXTRACT_PAGE_SCRIPT = `(() => {
  const mode = __MODE__;
  if (mode === "tables") {
    const tables = Array.from(document.querySelectorAll("table")).slice(0, 12);
    const results = tables.map((tbl, idx) => {
      const rows = Array.from(tbl.querySelectorAll("tr")).slice(0, 80).map((tr) =>
        Array.from(tr.querySelectorAll("th,td")).slice(0, 24).map((cell) =>
          (cell.innerText || cell.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120)
        )
      ).filter((r) => r.some(Boolean));
      return { index: idx + 1, rowCount: rows.length, rows };
    });
    return { title: document.title || "", url: location.href, tables: results };
  }
  const source =
    document.querySelector("main") ||
    document.querySelector("article") ||
    document.querySelector('[role="main"]') ||
    document.body;
  const clone = source ? source.cloneNode(true) : null;
  if (clone && clone.querySelectorAll) {
    clone.querySelectorAll("script,style,noscript,svg,iframe").forEach((el) => el.remove());
  }
  const text = clone
    ? (clone.innerText || clone.textContent || "")
        .replace(/\\r/g, "")
        .replace(/[ \\t]+/g, " ")
        .replace(/\\n{3,}/g, "\\n\\n")
        .trim()
        .slice(0, 16000)
    : "";
  return {
    title: document.title || "",
    url: location.href,
    scrollY: Math.round(window.scrollY || 0),
    scrollHeight: Math.round(document.documentElement?.scrollHeight || document.body?.scrollHeight || 0),
    viewportHeight: Math.round(window.innerHeight || 0),
    text,
  };
})()`;

export function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

export function safeWcMeta(wc: WebContents): { url: string; title: string } {
  if (wc.isDestroyed()) return { url: "", title: "" };
  try {
    return { url: wc.getURL(), title: wc.getTitle() };
  } catch {
    return { url: "", title: "" };
  }
}

export async function ensureGuestDebugger(rec: ManagedGuestRecord): Promise<void> {
  if (rec.webContents.isDestroyed()) {
    throw new Error("目标浏览器标签页已关闭。");
  }
  if (!rec.webContents.debugger.isAttached()) {
    rec.webContents.debugger.attach("1.3");
    rec.attached = true;
    rec.webContents.debugger.once("detach", () => {
      rec.attached = false;
    });
  }
}

export async function createIsolatedWorldContext(
  rec: ManagedGuestRecord,
  worldName = "VeloomIsolated"
): Promise<number> {
  await ensureGuestDebugger(rec);
  const dbg = rec.webContents.debugger;
  const { frameTree } = (await dbg.sendCommand("Page.getFrameTree")) as {
    frameTree?: { frame?: { id?: string } };
  };
  const frameId = frameTree?.frame?.id;
  if (!frameId) {
    throw new Error("无法获取当前页面主 Frame 标识，已中止隔离执行。");
  }
  const { executionContextId } = (await dbg.sendCommand("Page.createIsolatedWorld", {
    frameId,
    worldName,
  })) as { executionContextId?: number };
  if (typeof executionContextId !== "number") {
    throw new Error("无法创建隔离执行上下文，已中止隔离执行。");
  }
  return executionContextId;
}

export async function evaluateInIsolatedWorld<T>(
  rec: ManagedGuestRecord,
  expression: string,
  worldName = "VeloomIsolated"
): Promise<T> {
  const contextId = await createIsolatedWorldContext(rec, worldName);
  const dbg = rec.webContents.debugger;
  const res = (await dbg.sendCommand("Runtime.evaluate", {
    contextId,
    expression,
    returnByValue: true,
    awaitPromise: false,
  })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
  if (res?.exceptionDetails) {
    throw new Error(`隔离上下文执行失败：${res.exceptionDetails.text || "unknown error"}`);
  }
  return res?.result?.value as T;
}

function parseCdpAttributes(attrs?: string[]): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(attrs)) return map;
  for (let k = 0; k + 1 < attrs.length; k += 2) {
    const key = attrs[k]?.toLowerCase();
    if (key) map.set(key, attrs[k + 1] ?? "");
  }
  return map;
}

async function isBackendNodeDescendant(
  dbg: WebContents["debugger"],
  executionContextId: number,
  hitBackendNodeId: number,
  targetBackendNodeId: number
): Promise<boolean> {
  let targetObjId: string | undefined;
  let hitObjId: string | undefined;
  try {
    const [targetResolved, hitResolved] = (await Promise.all([
      dbg.sendCommand("DOM.resolveNode", { backendNodeId: targetBackendNodeId, executionContextId }),
      dbg.sendCommand("DOM.resolveNode", { backendNodeId: hitBackendNodeId, executionContextId }),
    ])) as [{ object?: { objectId?: string } }, { object?: { objectId?: string } }];
    targetObjId = targetResolved?.object?.objectId;
    hitObjId = hitResolved?.object?.objectId;
    if (!targetObjId || !hitObjId) return false;
    const res = (await dbg.sendCommand("Runtime.callFunctionOn", {
      objectId: targetObjId,
      arguments: [{ objectId: hitObjId }],
      returnByValue: true,
      functionDeclaration: `function(hitNode) {
        return Boolean(hitNode && (this === hitNode || (typeof this.contains === "function" && this.contains(hitNode))));
      }`,
    })) as { result?: { value?: unknown } };
    return res?.result?.value === true;
  } catch {
    return false;
  } finally {
    if (targetObjId)
      await dbg.sendCommand("Runtime.releaseObject", { objectId: targetObjId }).catch(() => {});
    if (hitObjId) await dbg.sendCommand("Runtime.releaseObject", { objectId: hitObjId }).catch(() => {});
  }
}

// Query actual AX nodes for candidate controls. Never synthesize their roles,
// accessible names or interaction IDs from page-supplied markup. If the
// candidate set cannot fill the snapshot, fall back to the full tree.
async function compactControls(rec: ManagedGuestRecord, limit: number, signal?: AbortSignal) {
  const cdp = rec.webContents.debugger;
  const max = Math.max(10, Math.min(250, Math.floor(limit)));
  const { frameTree } = await cdp.sendCommand("Page.getFrameTree");
  const { executionContextId } = await cdp.sendCommand("Page.createIsolatedWorld", {
    frameId: frameTree.frame.id,
    worldName: "VeloomSnapshot",
  });
  const objectGroup = "VeloomSnapshot" + crypto.randomUUID();
  try {
    const { result } = await cdp.sendCommand("Runtime.evaluate", {
      contextId: executionContextId,
      objectGroup,
      expression: `(()=>{
  const controls=document.querySelectorAll("button,a[href],area[href],input,textarea,select,option,summary,[role],[contenteditable],[tabindex]");
  if(controls.length<${max}||document.querySelector("iframe,object,embed,[aria-owns]"))return null;
  for (const element of document.querySelectorAll("*"))if(element.shadowRoot)return null;
  return Array.from(controls).slice(0,${max * 2});
 })()`,
    });
    if (!result.objectId) return;
    const props = await cdp.sendCommand("Runtime.getProperties", {
      objectId: result.objectId,
      ownProperties: true,
    });
    const nodeIds: string[] = props.result.flatMap((p: { name: string; value?: { objectId?: string } }) =>
      p.value?.objectId && /^\d+$/.test(p.name) ? [p.value.objectId] : []
    );
    const nodes: RawCdpAxNode[] = [];
    for (let i = 0; i < Math.min(nodeIds.length, max * 2); i += Math.min(16, max)) {
      signal?.throwIfAborted();
      const batch = await Promise.all(
        nodeIds.slice(i, i + Math.min(16, max)).map(async (objectId: string) => {
          const response = await cdp.sendCommand("Accessibility.getPartialAXTree", {
            objectId,
            fetchRelatives: false,
          });
          return response.nodes?.[0] as RawCdpAxNode | undefined;
        })
      );
      for (const node of batch) if (node) nodes.push(node);
      if (nodes.length >= max) {
        const snapshot = buildCompactAxSnapshot(nodes, max);
        if (snapshot.elements.length === max) return snapshot;
      }
    }
  } finally {
    await cdp.sendCommand("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
  }
}

export async function captureAxSnapshotOnGuest(
  rec: ManagedGuestRecord,
  opts?: { maxElements?: number; signal?: AbortSignal }
): Promise<{
  elements: BrowserSnapshotElement[];
  summaryText: string;
  metrics: { scrollY: number; scrollHeight: number; viewportHeight: number };
}> {
  await ensureGuestDebugger(rec);
  await rec.webContents.debugger.sendCommand("Accessibility.enable").catch(() => {});
  const limit = opts?.maxElements ?? 120;
  let snapshot = await compactControls(rec, limit, opts?.signal).catch(() => undefined);
  opts?.signal?.throwIfAborted();
  if (!snapshot) {
    const axRes = await rec.webContents.debugger.sendCommand("Accessibility.getFullAXTree");
    snapshot = buildCompactAxSnapshot(axRes.nodes ?? [], limit);
  }
  const { elements, summaryText } = snapshot;
  // Batch DOM.describeNode only for textbox/searchbox inputs (parallelism=16) to keep snapshot fast
  rec.refMap.clear();
  const inputEls = elements.filter((el) => el.role === "textbox" || el.role === "searchbox");
  const BATCH_SIZE = 16;
  for (let i = 0; i < inputEls.length; i += BATCH_SIZE) {
    if (opts?.signal?.aborted || rec.webContents.isDestroyed()) break;
    const batch = inputEls.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map(async (el) => {
        try {
          const desc = (await rec.webContents.debugger.sendCommand("DOM.describeNode", {
            backendNodeId: el.backendDOMNodeId,
          })) as { node?: { attributes?: string[] } };
          const attrs = desc?.node?.attributes ?? [];
          for (let k = 0; k + 1 < attrs.length; k += 2) {
            if (attrs[k]?.toLowerCase() === "type" && attrs[k + 1]) {
              el.inputType = attrs[k + 1]!.toLowerCase();
              break;
            }
          }
        } catch {
          // live inspection before act() will re-check attributes
        }
      })
    );
  }
  for (const el of elements) {
    rec.refMap.set(el.ref, el);
  }

  const metrics = await evaluateInIsolatedWorld<{
    scrollY: number;
    scrollHeight: number;
    viewportHeight: number;
  }>(
    rec,
    `({scrollY:Math.round(window.scrollY||0),scrollHeight:Math.round(document.documentElement?.scrollHeight||0),viewportHeight:Math.round(window.innerHeight||0)})`,
    "VeloomSnapshot"
  ).catch(() => ({ scrollY: 0, scrollHeight: 0, viewportHeight: 0 }));
  return { elements, summaryText, metrics };
}

export async function inspectLiveDomElement(
  rec: ManagedGuestRecord,
  ref: string,
  el: BrowserSnapshotElement
): Promise<{
  url: string;
  element: BrowserSnapshotElement;
  liveName?: string;
  liveNameCandidates?: string[];
  liveInputType?: string;
  staleReason?: string;
}> {
  if (rec.webContents.isDestroyed()) {
    return {
      url: "",
      element: el,
      staleReason: "目标浏览器标签页已关闭，请重新打开页面并调用 veloom_browser_snapshot。",
    };
  }
  const currentUrl = safeWcMeta(rec.webContents).url;
  if (rec.snapshotUrl && currentUrl && safeOrigin(rec.snapshotUrl) !== safeOrigin(currentUrl)) {
    rec.refMap.clear();
    return {
      url: currentUrl,
      element: el,
      staleReason: "页面已跳转至新站点，元素引用已失效，请重新调用 veloom_browser_snapshot。",
    };
  }
  try {
    await ensureGuestDebugger(rec);
    const dbg = rec.webContents.debugger;
    const [descRes, axRes, executionContextId] = await Promise.all([
      dbg
        .sendCommand("DOM.describeNode", { backendNodeId: el.backendDOMNodeId })
        .catch(() => null) as Promise<{ node?: { attributes?: string[] } } | null>,
      dbg
        .sendCommand("Accessibility.getPartialAXTree", {
          backendNodeId: el.backendDOMNodeId,
          fetchRelatives: false,
        })
        .catch(() => null) as Promise<{ nodes?: RawCdpAxNode[] } | null>,
      createIsolatedWorldContext(rec, "VeloomInspect"),
    ]);
    const attrMap = parseCdpAttributes(descRes?.node?.attributes);
    const attrType = (attrMap.get("type") ?? "").toLowerCase();
    const attrLabel = (attrMap.get("aria-label") || attrMap.get("title") || attrMap.get("placeholder") || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
    const axName =
      typeof axRes?.nodes?.[0]?.name?.value === "string"
        ? axRes.nodes[0].name.value.replace(/\s+/g, " ").trim().slice(0, 140)
        : "";

    const resolved = (await dbg.sendCommand("DOM.resolveNode", {
      backendNodeId: el.backendDOMNodeId,
      executionContextId,
    })) as { object?: { objectId?: string } };
    const objectId = resolved?.object?.objectId;
    if (!objectId) {
      return {
        url: currentUrl,
        element: el,
        staleReason: `元素 [${ref}] 已从当前页面移除，请重新调用 veloom_browser_snapshot。`,
      };
    }
    try {
      const res = (await dbg.sendCommand("Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        functionDeclaration: `function() {
          const type = (this.getAttribute && this.getAttribute("type")) || this.type || "";
          const attrText =
            (this.getAttribute && (this.getAttribute("aria-label") || this.getAttribute("title") || this.getAttribute("placeholder"))) ||
            "";
          const visibleText = this.innerText || this.textContent || this.value || "";
          const label = visibleText || attrText;
          return {
            connected: this.isConnected !== false,
            type: String(type).toLowerCase(),
            name: String(label).replace(/\\s+/g, " ").trim().slice(0, 140),
            visibleText: String(visibleText).replace(/\\s+/g, " ").trim().slice(0, 140),
            attrText: String(attrText).replace(/\\s+/g, " ").trim().slice(0, 140),
          };
        }`,
      })) as {
        result?: {
          value?: {
            connected?: boolean;
            type?: string;
            inputType?: string;
            name?: string;
            label?: string;
            visibleText?: string;
            attrText?: string;
          };
        };
      };
      const live = res?.result?.value;
      if (!live || typeof live !== "object") {
        return {
          url: currentUrl,
          element: el,
          staleReason: `无法核验目标元素 [${ref}] 的实时状态，已中止操作，请重新调用 veloom_browser_snapshot。`,
        };
      }
      if (live.connected === false) {
        return {
          url: currentUrl,
          element: el,
          staleReason: `元素 [${ref}] 已从当前页面移除，请重新调用 veloom_browser_snapshot。`,
        };
      }
      const liveVisible = (live.visibleText || live.name || live.label || "").trim();
      const liveNameCandidates = Array.from(
        new Set(
          [liveVisible, axName, attrLabel, live.attrText, live.name, live.label, el.name]
            .map((v) => (typeof v === "string" ? v.trim() : ""))
            .filter(Boolean)
        )
      );
      return {
        url: currentUrl,
        element: el,
        liveName: liveVisible || axName || attrLabel || el.name,
        liveNameCandidates,
        liveInputType: attrType || live.type || live.inputType || el.inputType,
      };
    } finally {
      await dbg.sendCommand("Runtime.releaseObject", { objectId }).catch(() => {});
    }
  } catch (err) {
    // Fail-closed: never fall back to a stale snapshot when live DOM verification fails
    return {
      url: currentUrl,
      element: el,
      staleReason: `实时核验目标元素 [${ref}] 失败（${err instanceof Error ? err.message : String(err)}），已中止操作以防绕过高危确认，请重新调用 veloom_browser_snapshot。`,
    };
  }
}

export interface ActLiveVerificationExpectation {
  expectedUrl: string;
  expectedLiveName: string;
  expectedLiveInputType: string;
  highRiskApproved: boolean;
  intent?: string;
}

/**
 * Re-inspects the live DOM element immediately before dispatching CDP mouse/input events
 * to prevent post-approval TOCTOU clickjacking or silent SPA mutation into a high-risk control.
 */
export async function verifyLiveElementBeforeAct(
  rec: ManagedGuestRecord,
  el: BrowserSnapshotElement,
  params: {
    action: "click" | "fill" | "select";
    ref: string;
    verification?: ActLiveVerificationExpectation;
  }
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const live = await inspectLiveDomElement(rec, params.ref.trim(), el);
  if (live.staleReason) {
    return { ok: false, error: live.staleReason };
  }
  if (params.verification) {
    const v = params.verification;
    if (safeOrigin(live.url) !== safeOrigin(v.expectedUrl) || live.url !== v.expectedUrl) {
      return {
        ok: false,
        error:
          "操作确认期间页面地址或来源发生变化，已中止执行以防点击劫持，请重新调用 veloom_browser_snapshot。",
      };
    }
    const actualName = live.liveName ?? el.name ?? "";
    const actualInputType = live.liveInputType ?? el.inputType ?? "";
    if (actualName !== v.expectedLiveName || actualInputType !== v.expectedLiveInputType) {
      return {
        ok: false,
        error:
          "操作确认期间目标元素内容或类型发生变化，已中止执行以防点击劫持，请重新调用 veloom_browser_snapshot。",
      };
    }
    if (!v.highRiskApproved) {
      const freshRisk = classifyHighRiskBrowserAction({
        action: params.action,
        url: live.url,
        elementRole: el.role,
        elementName: actualName,
        inputType: actualInputType,
        intent: v.intent,
      });
      if (freshRisk.highRisk) {
        return {
          ok: false,
          error: "目标元素在执行前变为高危操作，已中止执行，请重新快照并确认。",
        };
      }
    }
  }
  return { ok: true, url: live.url };
}

export async function dispatchGuestDomAction(
  rec: ManagedGuestRecord,
  el: BrowserSnapshotElement,
  params: { action: "click" | "fill" | "select"; ref: string; value?: string }
): Promise<void> {
  await ensureGuestDebugger(rec);
  const dbg = rec.webContents.debugger;
  await dbg.sendCommand("DOM.enable").catch(() => {});
  await dbg.sendCommand("DOM.scrollIntoViewIfNeeded", { backendNodeId: el.backendDOMNodeId }).catch(() => {});

  if (params.action === "click") {
    const box = (await dbg.sendCommand("DOM.getBoxModel", {
      backendNodeId: el.backendDOMNodeId,
    })) as { model?: { content?: number[] } };
    const quad = box?.model?.content;
    if (!quad || quad.length < 8) {
      throw new Error(`元素 ${params.ref} 当前不可见或无几何坐标，请重新快照。`);
    }
    const x = Math.round((quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4);
    const y = Math.round((quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4);
    const executionContextId = await createIsolatedWorldContext(rec, "VeloomClickCheck");
    const hit = (await dbg.sendCommand("DOM.getNodeForLocation", {
      x,
      y,
      includeUserAgentShadowDOM: false,
      ignorePointerEventsNone: false,
    })) as { backendNodeId?: number };
    const hitBackendId = hit?.backendNodeId;
    if (typeof hitBackendId !== "number" || hitBackendId <= 0) {
      throw new Error(`无法核验元素 ${params.ref} 坐标处的顶层节点，已中止点击以防点击劫持，请重新快照。`);
    }
    if (hitBackendId !== el.backendDOMNodeId) {
      const okHit = await isBackendNodeDescendant(dbg, executionContextId, hitBackendId, el.backendDOMNodeId);
      if (!okHit) {
        throw new Error(
          `元素 ${params.ref} 当前被其他页面元素或浮层遮挡，已中止点击以防点击劫持，请重新快照。`
        );
      }
    }
    rec.dispatchingCdpInput = true;
    try {
      await dbg.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left" });
      await dbg.sendCommand("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: "left",
        clickCount: 1,
      });
      await dbg.sendCommand("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: "left",
        clickCount: 1,
      });
    } finally {
      // Clear immediately after CDP dispatch BEFORE the settle sleep so user clicks aren't swallowed
      rec.dispatchingCdpInput = false;
    }
    await new Promise((r) => setTimeout(r, 350));
    return;
  }

  if (params.action === "fill") {
    const text = params.value ?? "";
    const executionContextId = await createIsolatedWorldContext(rec, "VeloomAction");
    await dbg.sendCommand("DOM.focus", { backendNodeId: el.backendDOMNodeId });
    const resolved = (await dbg.sendCommand("DOM.resolveNode", {
      backendNodeId: el.backendDOMNodeId,
      executionContextId,
    })) as { object?: { objectId?: string } };
    const objectId = resolved?.object?.objectId;
    rec.dispatchingCdpInput = true;
    try {
      if (objectId) {
        try {
          const focusCheck = (await dbg.sendCommand("Runtime.callFunctionOn", {
            objectId,
            returnByValue: true,
            functionDeclaration: `function() {
              this.focus && this.focus();
              const active = document.activeElement;
              const focusOk =
                !active ||
                active === this ||
                (typeof this.contains === "function" && this.contains(active)) ||
                (typeof this.getRootNode === "function" && this.getRootNode() !== document);
              if (!focusOk) {
                return { ok: false, error: "输入焦点被页面脚本转移至其他元素，已中止输入以防劫持。" };
              }
              if (this.isContentEditable) {
                const sel = window.getSelection();
                const range = document.createRange();
                range.selectNodeContents(this);
                sel && (sel.removeAllRanges(), sel.addRange(range));
                document.execCommand("delete");
                return { ok: true };
              }
              const proto = this.tagName === "TEXTAREA"
                ? HTMLTextAreaElement.prototype
                : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
              if (setter) setter.call(this, "");
              else if ("value" in this) this.value = "";
              this.dispatchEvent(new Event("input", { bubbles: true }));
              return { ok: true };
            }`,
          })) as { result?: { value?: { ok?: boolean; error?: string } } };
          if (focusCheck?.result?.value && focusCheck.result.value.ok === false) {
            throw new Error(focusCheck.result.value.error || "目标输入框无法安全聚焦。");
          }
        } finally {
          await dbg.sendCommand("Runtime.releaseObject", { objectId }).catch(() => {});
        }
      }
      if (text.length > 0) {
        await dbg.sendCommand("Input.insertText", { text });
      }
    } finally {
      rec.dispatchingCdpInput = false;
    }
    return;
  }

  // action === "select"
  const val = params.value ?? "";
  const executionContextId = await createIsolatedWorldContext(rec, "VeloomAction");
  const resolved = (await dbg.sendCommand("DOM.resolveNode", {
    backendNodeId: el.backendDOMNodeId,
    executionContextId,
  })) as { object?: { objectId?: string } };
  const objectId = resolved?.object?.objectId;
  if (!objectId) {
    throw new Error(`无法定位下拉控件 ${params.ref}。`);
  }
  try {
    const selectRes = (await dbg.sendCommand("Runtime.callFunctionOn", {
      objectId,
      returnByValue: true,
      arguments: [{ value: val }],
      functionDeclaration: `function(targetVal) {
        if (!this || this.tagName !== "SELECT") {
          return { ok: false, error: "目标元素不是原生 <select> 下拉框，请改用 click 打开选项后点击对应项。" };
        }
        const opt = Array.from(this.options).find(o => o.value === targetVal || o.text.trim() === targetVal);
        if (!opt) {
          return { ok: false, error: "未在下拉列表中找到匹配选项：" + targetVal };
        }
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
        if (setter) setter.call(this, opt.value);
        else this.value = opt.value;
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true };
      }`,
    })) as { result?: { value?: { ok?: boolean; error?: string } } };
    if (selectRes?.result?.value && !selectRes.result.value.ok) {
      throw new Error(selectRes.result.value.error || `选择下拉项失败：${val}`);
    }
  } finally {
    await dbg.sendCommand("Runtime.releaseObject", { objectId }).catch(() => {});
  }
}

export async function extractGuestContent(
  rec: ManagedGuestRecord,
  mode: "text" | "tables"
): Promise<unknown> {
  const script = EXTRACT_PAGE_SCRIPT.replace("__MODE__", JSON.stringify(mode));
  return evaluateInIsolatedWorld(rec, script, "VeloomExtract");
}
