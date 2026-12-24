import { BrowserWindow, dialog, shell } from "electron";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import type { PlanWorkRequest, ReportValue } from "../../../packages/shared/src/LoomPlanWork.js";
import { planWork, type PlanPort } from "./CorePlanWork.js";
import type { Access } from "./CoreAccess.js";
import type { MainRuntime } from "./MainRuntime.js";
import { verifyWorkspaceExcerpt } from "./CoreSources.js";

// Render the exact bytes just read back. No navigation, remote assets, scripts,
// profile, preload or file-system access are needed to check the chart.
export async function renderPlanReport(bytes: Buffer, values: ReportValue[]) {
  const win = new BrowserWindow({
    show: false,
    frame: false,
    width: 1040,
    height: Math.min(4200, 850 + values.length * 168),
    webPreferences: {
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
      webSecurity: true,
      partition: "plan-check",
    },
  });
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    await win.loadURL("data:text/html;base64," + bytes.toString("base64"));
    const inspectFrame = async () => {
      // A hidden renderer may reject capture before its first compositor frame.
      // Keep that failure within the same bounded retry as an empty frame.
      const page = await win.webContents
        .capturePage(undefined, { stayHidden: true, stayAwake: true })
        .catch(() => null);
      if (!page || page.isEmpty()) return false;
      const normalized = page.resize({ width: 1040 });
      const image = normalized.toBitmap();
      let ink = 0,
        bars = 0;
      for (let i = 0; i < image.length; i += 4) {
        const b = image[i],
          g = image[i + 1],
          r = image[i + 2];
        if (b < 120 && g < 110 && r < 100) ink++;
        if (
          Math.abs(b - 107) + Math.abs(g - 120) + Math.abs(r - 18) < 15 ||
          Math.abs(b - 47) + Math.abs(g - 89) + Math.abs(r - 188) < 15
        )
          bars++;
      }
      return ink > 350 && (!values.some((v) => v.quantity) || bars > 250);
    };
    for (let attempt = 0; attempt < 4; attempt++) {
      if (await inspectFrame()) return true;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return false;
  } catch {
    return false;
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

type Host = Pick<PlanPort, "state" | "journal" | "record"> & { access(): Promise<Access> };
const busy = new WeakSet<MainRuntime>();
export async function desktopPlanWork(rt: MainRuntime, input: PlanWorkRequest, api: Host) {
  const owner = rt.mainWindow;
  check(owner && !owner.isDestroyed() && !rt.isQuitting, "请回到 Veloom 主窗口核对");
  const frame = owner.webContents.mainFrame;
  const active = () =>
    !rt.isQuitting &&
    rt.mainWindow === owner &&
    !owner.isDestroyed() &&
    !owner.webContents.isDestroyed() &&
    owner.webContents.mainFrame === frame;
  check(!busy.has(rt), "一项成果正在核验，请稍候");
  busy.add(rt);
  try {
    const access = await api.access();
    check(access.enabled && active(), "请先启用脉络");
    return await planWork(input, {
      ...api,
      active,
      render: renderPlanReport,
      async source(e) {
        const binding = access.auth.bindings.find(
          (b) => b.source === e.source && b.category === "workspace" && !b.localOnly
        );
        const project = access.options.projects.find((p) => p.id === binding?.account);
        if (!active() || !project || !binding || binding.domain !== "work") return false;
        const text = await verifyWorkspaceExcerpt(
          project,
          e.source,
          e.locator,
          e.version,
          binding.domain,
          access.excludedRoot,
          !!access.auth.selection.officeProjectIds?.includes(project.id),
          access.exportOrigins
        );
        return (
          text !== undefined && e.start >= 0 && e.end > e.start && text.slice(e.start, e.end) === e.quote
        );
      },
      async confirm(review, body) {
        check(active() && owner.isVisible(), "请回到主窗口核对");
        const files = review.steps.filter((s) => s.status === "ready").map((s) => s.file);
        const detail = [
          review.caution ? "可能含敏感信息，请核对文件夹的共享范围。" : "",
          body,
          "本次只按核实的指标生成以下本地成果，不修改已有文件或发送消息。",
          review.directory,
          ...files,
          ...review.values.map((v) => v.source + " · " + v.label + " · " + v.metric + " " + v.amount),
          "未列出的方案步骤不在本次授权内。",
        ]
          .filter(Boolean)
          .join("\n");
        const result = await dialog.showMessageBox(owner, {
          type: "warning",
          message: "批准制作本地指标报告？",
          buttons: ["取消", "批准并制作"],
          cancelId: 0,
          defaultId: 0,
          noLink: true,
          detail,
        });
        return result.response === 1 && active();
      },
      reveal: (path) => {
        if (active()) shell.showItemInFolder(path);
      },
    });
  } finally {
    busy.delete(rt);
  }
}
