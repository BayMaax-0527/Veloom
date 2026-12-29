import {
  RightWorkbenchTabStrip,
  type StripTab,
} from "../../packages/ui/src/components/RightWorkbenchTabStrip.js";
import { useT } from "../../packages/ui/src/app/UseLocale.js";
import { noop, sampleProject } from "./VisualBaselineMockData.js";

export function SceneDetachedWorkbench() {
  const { locale, t } = useT();
  const isEn = locale === "en-US";
  const tabs: StripTab[] = [
    {
      id: "preview:/Users/demo/Workspace/Veloom/roadmap.vmap",
      kind: "preview",
      title: isEn ? "2027-Strategy-Roadmap.vmap" : "云帆2027年度战略规划.vmap",
      initialMode: "preview",
      entry: {
        name: isEn ? "2027-Strategy-Roadmap.vmap" : "云帆2027年度战略规划.vmap",
        path: "/Users/demo/Workspace/Veloom/roadmap.vmap",
        relativePath: "roadmap.vmap",
        ext: ".vmap",
        isDirectory: false,
        size: 4096,
        mtimeMs: 1765000000000,
      },
    },
    {
      id: "preview:/Users/demo/Workspace/Veloom/report.docx",
      kind: "preview",
      title: isEn ? "Q4-Review-Report.docx" : "云帆3.0项目验收复盘.docx",
      initialMode: "preview",
      entry: {
        name: isEn ? "Q4-Review-Report.docx" : "云帆3.0项目验收复盘.docx",
        path: "/Users/demo/Workspace/Veloom/report.docx",
        relativePath: "report.docx",
        ext: ".docx",
        isDirectory: false,
        size: 16384,
        mtimeMs: 1765000000000,
      },
    },
    {
      id: "changes",
      kind: "changes",
      title: t("dr.guide.changes"),
    },
  ];

  return (
    <div
      data-testid="detached-workbench-window"
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        background: "var(--vl-surface)",
        color: "var(--vl-ink)",
      }}
    >
      <RightWorkbenchTabStrip
        tabs={tabs}
        activeTabId={tabs[0]!.id}
        visible={true}
        fullscreen={false}
        detached={true}
        detachedPlatform="darwin"
        detachedProjectId={sampleProject.id}
        detachedProjectName={sampleProject.name}
        detachedProjectRoot={sampleProject.path}
        windowId="det-visual-1"
        dockContext={{
          originKind: "space",
          originSessionId: null,
          mainNavTab: "space",
          mainProjectId: sampleProject.id,
          mainActiveSessionId: "sess-1",
          mainActiveSessionTitle: isEn ? "Release Review" : "发布评审对话",
          recentSessions: [
            {
              id: "sess-1",
              title: isEn ? "Release Review" : "发布评审对话",
              updatedAt: 1767002400000,
            },
          ],
          activePreviewFilePath: "/Users/demo/Workspace/Veloom/roadmap.vmap",
          isSinglePreviewTab: false,
        }}
        onSelectTab={noop}
        onCloseTab={noop}
        onOpenGuide={noop}
        onToggleFullscreen={noop}
        onCollapse={noop}
        onDockToMain={noop}
      />
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: 32,
          color: "var(--vl-muted)",
          fontSize: "var(--vl-text-sm)",
        }}
      >
        {isEn
          ? "Detached Workbench Canvas · Single-row tab bar aligned with macOS traffic lights"
          : "独立工作台画布 · 单行标签栏与 macOS 红绿灯及右侧操作胶囊对齐"}
      </div>
    </div>
  );
}
