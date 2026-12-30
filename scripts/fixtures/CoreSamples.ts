import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import {
  type Binding,
  emptySelection,
  hash,
  type Original,
  type ReadPage,
} from "../../packages/context-loom/src/core/Contracts.js";
import { windowStart } from "../../packages/context-loom/src/core/WindowAging.js";
import { moveToSystemTrash } from "../../packages/shared/src/SafeTrash.js";

export function isolatedRoot(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "veloom-core-")));
  t.after(async () => {
    await moveToSystemTrash(root).catch(() => {});
  });
  return root;
}
export const noon = "2026-12-08T04:00:00.000Z";
export const owner = {
  ...emptySelection,
  name: "陈澈",
  role: "项目负责人",
  rules: "实名名册不发群，不能代我承诺未确定的期限。",
};
export const workspace: Binding = {
  source: "workspace:one",
  category: "workspace",
  account: "one",
  label: "项目资料",
  domain: "work",
  fingerprint: "bound-one",
};
export const mailbox: Binding = {
  source: "mail:one",
  category: "mail",
  account: "me@example.test",
  label: "收件箱",
  domain: "work",
  fingerprint: "bound-mail",
};
export const sent: Binding = { ...mailbox, source: "sent:one", category: "sent", label: "已发送" };
export const capture: Binding = {
  ...workspace,
  source: "capture:work",
  category: "capture",
  label: "快速收集",
};

// Input only. Assertions and evaluation answers live outside the model's material scope.
export const samples = {
  ask: "运营组 2026年四季度 人才盘点。陈澈，请你周三前回复确认本批是否按15人上报。附件由周南上传。",
  roster: "运营组 2026年四季度 人才盘点。已核对名册，正式12人，另有候补3人。",
  meeting:
    "运营组 2026年四季度 人才盘点。评审纪要，候补是否计入本批上报人数尚未决定，由陈澈决定。附件由周南负责。",
  approved: "运营组 2026年四季度 人才盘点。评审委员会已批准，本批上报15人，包含3名候补。",
  last: "运营组 2026年三季度 人才盘点。上报10人，已办结。",
  answer: "运营组 2026年四季度 人才盘点。本批确认按正式12人上报，3名候补单列。",
  other: "运营组 2026年四季度 人才盘点。会议室已订好。",
  pilot:
    "渠道组 2026年四季度 北辰试点。审批表写试点人数为40人，数量还没有批准。陈澈，请先将说明书格式调整为二级标题，人数不要动。",
  guide: "# 试点流程\n\n渠道组 2026年四季度 北辰试点。说明书中试点人数为60人，仍待核准。",
  dates: "财务组 2026年四季度 预算汇总。周五部门上报，周四财务复核，周三集团签发，各节点任务不同。",
  delay: "财务组 2026年四季度 预算汇总。董事长已正式决定，本批集团签发从周三改为下周一。",
  guess: "财务组 2026年四季度 预算汇总。我猜董事长会同意集团签发延到下周一。",
  role: "渠道组 2026年四季度 北辰试点。张总负责项目。",
  newRole: "渠道组 2026年四季度 北辰试点。董事会正式任命李总接替张总，担任项目负责人，即日生效。",
  discussion: "渠道组 2026年四季度 北辰试点。王经理、李总、曹总和小刘在讨论重启，仍未作决定。",
  sales: "渠道组 2026年四季度 营收复核。结算营业额1200万元，分成按营业额的10%计算。",
  correction: "渠道组 2026年四季度 营收复核。财务核定同期重复统计，原营业额1200万元应更正为980万元。",
  refund: "渠道组 2026年四季度 营收复核。财务确认原营业额1200万元在结算时正确，后发生退单，现营业额980万元。",
};
export function original(text: string, object = "doc", extra: Partial<Original> = {}): Original {
  return {
    object,
    version: hash(text),
    origin: object,
    when: "2026-12-07T04:00:00.000Z",
    title: object,
    locator: object,
    text,
    actor: "",
    ...extra,
  };
}
export function page(
  source: Binding,
  items: Original[],
  until = noon,
  extra: Partial<ReadPage> = {}
): ReadPage {
  return {
    source: source.source,
    fingerprint: source.fingerprint,
    from: windowStart(until),
    until,
    items,
    gaps: [],
    cursor: "",
    next: "",
    complete: true,
    ...extra,
  };
}
