import { OnboardingWizard } from "../../packages/ui/src/components/OnboardingWizard.js";
import AppBlock from "../../packages/ui/src/components/surface/AppBlock.js";
import SurfaceCard from "../../packages/ui/src/components/surface/SurfaceCard.js";
import { noop, samplePrefs, sampleProvider } from "./VisualBaselineMockData.js";

declare const VELOOM_SURFACE_EXAMPLES: string[];

const SURFACE_CATALOG_SPEC = JSON.stringify({
  root: "panel",
  state: { plan: "pro", qty: 12, tax: true, step: 1 },
  elements: {
    panel: {
      type: "Card",
      props: { title: "采购核验面板", badge: "试算", tone: "warn", collapsible: true },
      children: ["badges", "kpis", "form", "sw", "warnBox", "dangerBox", "steps", "diff"],
    },
    badges: {
      type: "Stack",
      props: { direction: "row", gap: "sm" },
      children: ["bAccent", "bOk", "bWarn", "bDanger"],
    },
    bAccent: { type: "Badge", props: { label: "强调", tone: "accent" } },
    bOk: { type: "Badge", props: { label: "已核验", tone: "success" } },
    bWarn: { type: "Badge", props: { label: "待复核", tone: "warn" } },
    bDanger: { type: "Badge", props: { label: "超预算", tone: "danger" } },
    kpis: {
      type: "MetricRow",
      props: {
        items: [
          { label: "二期偏差", value: "+38 万", tone: "danger" },
          { label: "合规率", value: "98.5%", tone: "success" },
        ],
      },
    },
    form: { type: "Grid", props: { cols: 2, gap: "sm" }, children: ["sel", "num"] },
    sel: {
      type: "Select",
      props: {
        label: "方案",
        bind: "/plan",
        options: [
          { value: "std", label: "标准" },
          { value: "pro", label: "加急" },
        ],
      },
    },
    num: { type: "Input", props: { label: "数量", type: "number", bind: "/qty" } },
    sw: { type: "Switch", props: { label: "含税口径", description: "本地切换", bind: "/tax" } },
    warnBox: { type: "Callout", props: { title: "审批提醒", body: "超预算需财务会签。", tone: "warn" } },
    dangerBox: { type: "Callout", props: { title: "风险提示", body: "交期已逼近红线。", tone: "danger" } },
    steps: {
      type: "Steps",
      props: {
        activeBind: "/step",
        steps: [
          { title: "初筛报价", detail: "已完成" },
          { title: "法务复核", detail: "进行中", status: "当前" },
        ],
      },
    },
    diff: {
      type: "DiffView",
      props: { before: "原交期：10 个工作日", after: "新交期：7 个工作日", mode: "split" },
    },
  },
});

const SURFACE_SUGGESTIONS_SPEC = JSON.stringify({
  root: "wrap",
  state: { todoDone: false },
  elements: {
    wrap: {
      type: "Card",
      props: { title: "Loomi 建议卡集" },
      children: ["todo", "ev", "confirm", "tbl", "draft", "mem"],
    },
    todo: {
      type: "LoomiTodo",
      props: { title: "确认二期采购预算", body: "周五前反馈财务口径", bind: "/todoDone" },
    },
    ev: { type: "LoomiEvent", props: { title: "采购评审会", time: "周四 15:00", location: "302 会议室" } },
    confirm: {
      type: "LoomiConfirm",
      props: { title: "切换分批下单方案", impacts: ["二期延后至 Q1", "免除额外财务审批"] },
    },
    tbl: {
      type: "LoomiDataTable",
      props: {
        title: "供应商对比",
        columns: [
          { key: "vendor", label: "供应商" },
          { key: "price", label: "报价(万)" },
        ],
        rows: [
          { vendor: "星云设备", price: 120 },
          { vendor: "华辰机电", price: 158 },
        ],
      },
    },
    draft: {
      type: "LoomiDraft",
      props: { title: "回复采购中心", body: "一期按 120 万分批下单，备用节点顺延。" },
    },
    mem: {
      type: "LoomiMemory",
      props: { title: "历史免批红线", body: "单季免批上限 120 万元", source: "财务制度" },
    },
  },
});

export function SurfaceScene() {
  return (
    <main
      style={{
        display: "grid",
        gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 0.95fr) minmax(0, 0.95fr)",
        gap: 16,
        padding: "12px 20px",
        height: "100%",
        overflow: "auto",
        background: "var(--vl-side)",
      }}
    >
      <div className="vl-markdown">
        <SurfaceCard code={VELOOM_SURFACE_EXAMPLES[0]!} bridge={{ prefill: noop }} expand={noop} />
        <SurfaceCard code={VELOOM_SURFACE_EXAMPLES[1]!} bridge={{}} />
      </div>
      <div className="vl-markdown">
        <SurfaceCard code={SURFACE_CATALOG_SPEC} bridge={{ prefill: noop }} />
        <SurfaceCard code={VELOOM_SURFACE_EXAMPLES[2]!} bridge={{}} />
        <AppBlock code="<div>离线应用预览</div>" active expand={noop} />
      </div>
      <aside className="vl-markdown">
        <SurfaceCard code={SURFACE_SUGGESTIONS_SPEC} bridge={{ prefill: noop, promote: async () => true }} />
      </aside>
    </main>
  );
}

export function SceneOnboarding({ locale }: { locale?: "zh-CN" | "en-US" }) {
  return (
    <OnboardingWizard
      open
      providers={[sampleProvider]}
      activeProject={null}
      themePreference="light"
      preferences={locale ? { ...samplePrefs, locale } : samplePrefs}
      onOpenSettingsProviders={noop}
      onPickProject={async () => {}}
      onCreateShowcase={async () => {}}
      onComplete={async () => {}}
      onClose={noop}
    />
  );
}
