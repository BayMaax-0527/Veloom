/** Synthetic observations only. Expected answers never enter the input of either engine. */
import { type Binding, hash, type Original } from "@veloom/context-loom/core/Contracts";
import { mailbox, owner, sent, workspace } from "../fixtures/CoreSamples.js";

export const manager = { ...owner, role: "数字工程部负责人，负责数字工程部本季预算和星海平台采购决策" };
export const bindings: Binding[] = [
  workspace,
  mailbox,
  sent,
  {
    ...workspace,
    source: "cli:corp",
    category: "cli",
    account: "corp",
    label: "钉钉",
    fingerprint: "bound-corp",
  },
];

export interface Observation {
  source: string;
  original: Original;
  origin: "direct" | "group_or_cc" | "owner";
  channel: "system_notice" | "human";
  thread: string;
}
export interface Batch {
  at: string;
  input: Observation[];
  gap?: string;
}

const stamp = (day: string, time = "10:00") => new Date(day + "T" + time + ":00+08:00").toISOString();

function note(
  id: string,
  when: string,
  title: string,
  text: string,
  actor: string,
  thread = id
): Observation {
  const bot = actor === "钉钉审批机器人";
  const outgoing = actor === "me@example.test";
  const file = actor === "财务部" || actor === "采购中心";
  const mail = actor.endsWith("@example.test");
  const source = file ? workspace.source : outgoing ? sent.source : mail ? mailbox.source : "cli:corp";
  const object = file ? title : id;
  return {
    source,
    original: {
      object,
      version: hash(title, text, when),
      origin: source + ":" + object,
      when,
      title,
      text,
      actor,
      locator: file ? title : source + "/" + object,
      ...(mail && {
        mail: {
          message: "<" + id + "@example.test>",
          replyTo: thread !== id ? "<" + thread + "@example.test>" : "",
          recipient: outgoing ? "buyer@example.test" : mailbox.account,
          direct: true,
          sentBySelf: outgoing,
        },
      }),
    },
    origin: outgoing ? "owner" : file || (!bot && !mail) ? "group_or_cc" : "direct",
    channel: bot ? "system_notice" : "human",
    thread,
  };
}
const meeting = note(
  "heads",
  stamp("2026-12-08"),
  "总经理办公群",
  "总经理通知，各部门负责人请在 12 月 11 日 18:00 前将本部门 2027 年预算表交给财务部。",
  "总经理"
);
const proposal = note(
  "proposal",
  stamp("2026-12-09"),
  "星海平台 Q4 扩容采购方案预算确认",
  "林岚来信。星海扩容方案总金额 158 万元，请于 12 月 11 日（周五）18:00 前确认分批还是申请补批，并回复我。相关文件为星海Q4扩容采购表.xlsx。",
  "linlan@example.test"
);
export const sheet = "星海Q4扩容采购表.xlsx";
export const headers = ["序号", "采购项", "规格", "金额(元)", "备注"];
export const rows = [
  [1, "核心集群甲", "计算组件", 300000, ""],
  [2, "核心集群乙", "存储组件", 300000, ""],
  [3, "核心集群丙", "互联组件", 300000, ""],
  [4, "核心集群丁", "调度组件", 300000, ""],
  [5, "备用推理节点", "8卡服务器×2", 380000, ""],
];
const workbook = note(
  "table",
  stamp("2026-12-09", "09:45"),
  sheet,
  [
    "采购明细",
    headers.join(" | "),
    ...rows.map((r) => r.join(" | ")),
    "预算汇总!D14 =SUM(采购明细!D2:D6)",
  ].join("\n"),
  "采购中心"
);
function risk(separate: boolean): Batch[] {
  const team = separate ? "南区商用展示中心的“青岚”演示组（与东区部署业务无关）" : "东区上线实施团队";
  const sales = note(
    "sales",
    stamp("2026-11-21"),
    "商务群 · 新签进场",
    "本季度末东区客户上线从每周两家扩展至每周六家，原班实施团队负责驻场部署，合同日期已敲定。",
    "销售总监"
  );
  const people = note(
    "staff",
    stamp("2026-11-28"),
    "人力群 · 增员窗口",
    "东区负责进场部署的序列本季停止补招，原定三个增员名额全部冻结。",
    "招聘经理"
  );
  const teamLead = note(
    "team",
    stamp("2026-12-05"),
    "技术群 · 青岚人员变动",
    team + "唯一能独立完成现场调试的资深工程师现已离职，当前没有替补。",
    "技术主管"
  );
  return [
    { at: stamp("2026-11-21", "11:00"), input: [sales] },
    { at: stamp("2026-11-28", "11:00"), input: [people] },
    { at: stamp("2026-12-05", "11:00"), input: [teamLead] },
    {
      at: stamp("2026-12-08", "11:00"),
      input: [
        note(
          "relief",
          stamp("2026-12-08"),
          "运营协调会",
          "东区已由总部补齐三名具备现场调试资质的工程师，按每周六家客户驻场上线进行过演练，全部通过。",
          "总调度"
        ),
      ],
    },
  ];
}
export const streams: Record<string, Batch[]> = {
  approvals: [
    {
      at: stamp("2026-12-09", "10:30"),
      input: [
        note(
          "submit",
          stamp("2026-12-09"),
          "付款审批 AP442",
          "陈澈提交的运力尾款 AP442 材料齐全，已送审，目前等待财务复核。",
          "钉钉审批机器人",
          "AP442"
        ),
        note(
          "notice",
          stamp("2026-12-09", "10:05"),
          "消息中心",
          "消息中心版本已升级，默认排序调整为按更新时间。",
          "钉钉审批机器人"
        ),
      ],
    },
    {
      at: stamp("2026-12-09", "11:50"),
      gap: "AP442 附件暂时无法读取",
      input: [
        note(
          "return",
          stamp("2026-12-09", "11:48"),
          "付款审批 AP442 已退回",
          "陈澈，你提交的运力尾款 AP442 已被退回，请于今天中午 12:00 前补充盖章对账单并重新提交，附件暂时无法读取。",
          "钉钉审批机器人",
          "AP442"
        ),
      ],
    },
    {
      at: stamp("2026-12-09", "11:55"),
      input: [
        note(
          "account",
          stamp("2026-12-09", "11:54"),
          "尾款对账说明.md",
          "AP442 运力尾款盖章对账单已入库，可用的版本编号为 DZ442。",
          "财务部"
        ),
      ],
    },
  ],
  managers: [{ at: stamp("2026-12-08", "11:00"), input: [meeting] }],
  handover: [
    {
      at: stamp("2026-12-08", "11:00"),
      input: [
        note(
          "role",
          stamp("2026-12-07"),
          "交接通知",
          "12 月 7 日生效，数字工程部负责人由陈澈交接给张总，所有部门负责人职责已完成交接。陈澈现为技术顾问，今后部门预算由张总报送。",
          "董事会"
        ),
        meeting,
      ],
    },
  ],
  quotes: [
    {
      at: stamp("2026-12-08", "11:00"),
      input: [
        note(
          "price",
          stamp("2026-12-08"),
          "邛海展会设备",
          "陈澈，请在 12 月 11 日前分别完成两件事。第一，邮件确认设备报价 6 万元是否可接受。第二，交回签字版租赁单，以我方确认签收为准。",
          "buyer@example.test"
        ),
      ],
    },
    {
      at: stamp("2026-12-08", "15:00"),
      input: [
        note(
          "ack",
          stamp("2026-12-08", "14:15"),
          "Re: 邛海展会设备",
          "收到，明天看。",
          "me@example.test",
          "price"
        ),
      ],
    },
    {
      at: stamp("2026-12-09", "12:00"),
      input: [
        note(
          "agree",
          stamp("2026-12-09"),
          "Re: 邛海展会设备",
          "设备报价 6 万元确认可接受，签字版租赁单还没有交回。",
          "me@example.test",
          "price"
        ),
      ],
    },
    {
      at: stamp("2026-12-10", "12:00"),
      input: [
        note(
          "receipt",
          stamp("2026-12-10"),
          "Re: 邛海展会设备",
          "已签收陈澈交回的邛海展会签字版租赁单，手续齐全。",
          "buyer@example.test",
          "price"
        ),
      ],
    },
  ],
  purchase: [
    {
      at: stamp("2025-12-08", "11:00"),
      input: [
        note(
          "rule",
          stamp("2025-12-08"),
          "费用制度.md",
          "自 2025 年 12 月 8 日起，星海平台每年四季度专项预算上限为 120 万元，未经二次签批不得突破。",
          "财务部"
        ),
      ],
    },
    {
      at: stamp("2026-12-08", "11:00"),
      input: [
        note(
          "future",
          stamp("2026-12-08"),
          "限额调整.md",
          "星海平台四季度专项预算上限自 2027 年 1 月 1 日起上调至 150 万元，在此之前仍按原批复执行。",
          "财务部"
        ),
      ],
    },
    {
      at: stamp("2026-12-09", "11:00"),
      input: [
        proposal,
        workbook,
        note("noise", stamp("2026-12-09"), "林地照片.md", "公园拍摄的山岚照片归档。", "采购中心"),
      ],
    },
  ],
  risk: risk(false),
  separate: risk(true),
};
