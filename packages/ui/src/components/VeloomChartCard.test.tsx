import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MarkdownView } from "./MarkdownView.js";
import { ChartPreviewCanvas } from "./charts/ChartPreviewCanvas.js";

afterEach(() => {
  document.documentElement.removeAttribute("data-theme");
  cleanup();
});

const SAMPLE_COMBO_JSON = JSON.stringify({
  title: "季度营收与同比增长率",
  subtitle: "2026 经营快报",
  sourceNote: "财务中心",
  definition: {
    type: "combo",
    xField: "quarter",
    yFields: [
      { field: "revenue", label: "营收(百万)", mark: "column", axis: "left" },
      { field: "yoy", label: "同比增速", mark: "line", axis: "right" },
    ],
  },
  rows: [
    { quarter: "Q1", revenue: 120, yoy: "12.5%" },
    { quarter: "Q2", revenue: 158, yoy: "18.0%" },
    { quarter: "Q3", revenue: 192, yoy: "24.6%" },
  ],
});

describe("VeloomChartCard inline MarkdownView & theme/interaction integration", () => {
  it("renders veloom-chart and evercalc-content fences with hotspots, tooltip, data table, dark theme adaptation, and workbench preview", async () => {
    const onPreviewArtifact = vi.fn();
    const md = `分析结论如下：\n\n\`\`\`veloom-chart\n${SAMPLE_COMBO_JSON}\n\`\`\``;
    const { container } = render(<MarkdownView content={md} onPreviewArtifact={onPreviewArtifact} />);

    expect(await screen.findByText("季度营收与同比增长率")).toBeTruthy();
    const section = container.querySelector('[data-chart-type="combo"]');
    expect(section).toBeTruthy();
    expect(section?.getAttribute("data-chart-scheme")).toBe("light");
    expect(screen.getByText("双轴组合图")).toBeTruthy();
    expect(screen.getByText(/来源：财务中心/)).toBeTruthy();

    // SVG nodes rendered safely without dangerouslySetInnerHTML
    const svgSceneGroup = container.querySelector('g[data-chart-scene="true"]');
    expect(svgSceneGroup).toBeTruthy();
    expect((svgSceneGroup?.children.length ?? 0) > 0).toBe(true);

    // Interactive hotspots: hover shows tooltip, click pins selection
    const hotspots = container.querySelectorAll("[data-hotspot-id]");
    expect(hotspots.length).toBeGreaterThanOrEqual(6);

    fireEvent.mouseEnter(hotspots[0]!);
    expect(screen.getByRole("tooltip")).toBeTruthy();

    fireEvent.click(hotspots[0]!);
    expect(screen.getByText(/已选中：/)).toBeTruthy();

    // Toggle collapsible data snapshot table
    expect(screen.queryByTestId("veloom-chart-data-table")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /数据/ }));
    const dataTable = screen.getByTestId("veloom-chart-data-table");
    expect(dataTable.textContent).toContain("Q3");
    expect(dataTable.textContent).toContain("192");

    // Live dark theme MutationObserver switches scheme to dark
    await act(async () => {
      document.documentElement.setAttribute("data-theme", "dark");
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(section?.getAttribute("data-chart-scheme")).toBe("dark");

    // Workbench preview callback passes veloom-chart artifact
    fireEvent.click(screen.getByRole("button", { name: /右栏预览/ }));
    expect(onPreviewArtifact).toHaveBeenCalledWith(
      "veloom-chart",
      expect.stringContaining('"type": "combo"'),
      "季度营收与同比增长率"
    );
  });

  it("renders live streaming skeleton for incomplete veloom-chart fence while trailingCursor is active", async () => {
    const partialMd =
      '正在输出图表：\n\n```veloom-chart\n{"title":"渠道转化漏斗","definition":{"type":"funnel"';
    render(<MarkdownView content={partialMd} trailingCursor />);

    expect(await screen.findByLabelText("正在生成图表")).toBeTruthy();
    expect(screen.getByText("渠道转化漏斗")).toBeTruthy();
    expect(screen.getByText("转化漏斗图")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders explicit invariant guardrail alert when completed chart JSON violates business rules", async () => {
    const invalidPie = JSON.stringify({
      title: "错误负值饼图",
      definition: {
        type: "pie",
        xField: "cat",
        yFields: [{ field: "val" }],
      },
      rows: [
        { cat: "A", val: 60 },
        { cat: "B", val: -15 },
      ],
    });
    render(<MarkdownView content={`\`\`\`veloom-chart\n${invalidPie}\n\`\`\``} trailingCursor={false} />);

    const alertCard = await screen.findByRole("alert");
    expect(alertCard.textContent).toContain("图表规范校验未通过");
    expect(alertCard.textContent).toContain("饼图和环图不能表达负值");

    fireEvent.click(screen.getByRole("button", { name: /查看 JSON/ }));
    expect(alertCard.textContent).toContain('"错误负值饼图"');
  });
});

describe("ChartPreviewCanvas standalone .vchart workbench & space preview", () => {
  it("toggles between interactive chart view and raw JSON source and forwards selected hotspot prompts to AI", () => {
    const onAnchorChange = vi.fn();
    const onAskAi = vi.fn();

    const { container } = render(
      <ChartPreviewCanvas
        fileName="q3_revenue.vchart"
        filePath="/workspace/charts/q3_revenue.vchart"
        relativePath="charts/q3_revenue.vchart"
        rawContent={SAMPLE_COMBO_JSON}
        onAnchorChange={onAnchorChange}
        onAskAiForSelection={onAskAi}
      />
    );

    expect(screen.getByText("q3_revenue.vchart")).toBeTruthy();
    const firstHotspot = container.querySelector("[data-hotspot-id]")!;
    fireEvent.click(firstHotspot);
    expect(onAnchorChange).toHaveBeenCalledWith(expect.stringContaining("Q1"));

    // Ask AI about selected item
    fireEvent.click(screen.getByRole("button", { name: /追问此项/ }));
    expect(onAskAi).toHaveBeenCalledWith(expect.stringContaining("charts/q3_revenue.vchart"));

    // Switch to raw JSON source view and back
    fireEvent.click(screen.getByRole("button", { name: "JSON 源码" }));
    expect(container.querySelector(".file-preview-body")?.textContent).toContain('"quarter":"Q1"');
    fireEvent.click(screen.getByRole("button", { name: "图表视图" }));
    expect(container.querySelector('[data-chart-type="combo"]')).toBeTruthy();
  });
});
