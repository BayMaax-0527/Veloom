import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { check, hash, requireItem } from "../../../packages/context-loom/src/core/Contracts.js";
import { disclosure } from "../../../packages/context-loom/src/core/Disclosure.js";
import { accessibleLibrary } from "../../../packages/shared/src/LibraryAccess.js";
import type { CoreState, EvidenceView } from "../../../packages/shared/src/LoomCoreTypes.js";
import {
  displayAmount,
  reportInputs,
  type ReportValue,
  type PlanWorkRequest,
  type PlanWorkReview,
  type PlanStepView,
} from "../../../packages/shared/src/LoomPlanWork.js";
import { exportFolder } from "./CoreExportFiles.js";
import type { PlanFailure, PlanJournal, PlanProgress, PlanReceipt } from "./CorePlanJournal.js";
import { available, checksum, readResult, writeResult } from "./CorePlanFiles.js";
import { report, sheet, verifySheet } from "./CorePlanOutput.js";

export interface PlanPort {
  state(): Promise<CoreState>;
  journal(command: PlanJournal): Promise<PlanProgress | undefined>;
  record(origin: string): Promise<void>;
  source(e: EvidenceView): Promise<boolean>;
  active(): boolean;
  confirm(review: PlanWorkReview, body: string): Promise<boolean>;
  render(bytes: Buffer, values: ReportValue[]): Promise<boolean>;
  reveal(path: string): void;
}

const command = z.strictObject({
  op: z.enum(["review", "produce", "accept", "reveal"]),
  id: z.string().min(1).max(256),
  revision: z.number().int().positive(),
  proposal: z.string().min(1).max(256),
  basis: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  fileId: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
const changed = "方案、依据或授权已改变，请重新核对";
const now = () => new Date().toISOString();

function describe(state: CoreState, req: PlanWorkRequest) {
  const { options: o } = state;
  const doc = requireItem(
    state.documents.find((d) => d.id === req.id),
    changed
  );
  const p = requireItem(
    doc.proposals.find((p) => p.id === req.proposal),
    changed
  );
  check(doc.revision === req.revision, changed);
  const library = new Map(accessibleLibrary(state).map((d) => [d.id, d]));
  const inputs = reportInputs(doc, p, o, library);
  if (typeof inputs === "string") throw new Error(inputs);
  const { project, refs, numeric, values, material } = inputs;
  const caution =
    p.risk ||
    doc.risk ||
    disclosure(material, o.selection.rules) ||
    p.documentRefs!.map((r) => library.get(r.id)?.risk).find(Boolean);
  const title = doc.topic + " · 指标分析";
  const seal = hash(
    "local-report-v1",
    o.revision,
    doc.id,
    doc.revision,
    p,
    refs,
    values,
    title,
    doc.period,
    project.id,
    project.path,
    caution
  );
  return {
    scope: o.revision,
    project,
    title,
    period: doc.period,
    seal,
    values,
    numeric,
    body: p.body,
    caution,
  };
}

type Part = { view: PlanStepView; facts: EvidenceView[]; rows: ReportValue[]; chart: boolean };
function schedule(plan: ReturnType<typeof describe>, basis: string) {
  const sources = [...new Set(plan.numeric.map((e) => e.origin))];
  const steps: Part[] = [];
  for (const origin of [...sources, ""]) {
    const chart = !origin;
    const facts = plan.numeric.filter((e) => chart || e.origin === origin);
    const rows = plan.values.filter((v) => facts.some((e) => e.id === v.ref));
    const id = hash(basis, chart ? "report" : "sheet", origin);
    const part = chart ? "指标分析.html" : "指标核对表 " + (steps.length + 1) + ".xlsx";
    const file = "脉络成果 " + basis.slice(0, 12) + " · " + part;
    const label = chart ? "汇总指标并绘图" : facts[0].title;
    steps.push({ facts, rows, chart, view: { id, label, file, status: "ready" } });
  }
  return steps;
}

export async function planWork(input: PlanWorkRequest, port: PlanPort): Promise<PlanWorkReview> {
  const req = command.parse(input);
  const plan = describe(await port.state(), req);
  const folder = await exportFolder(plan.project.path);
  const dir = await lstat(folder.folder, { bigint: true });
  const basis = hash(plan.seal, folder.folder, String(dir.dev), String(dir.ino));
  const guard = async () => {
    check(
      port.active() && (await folder.current()) && describe(await port.state(), req).seal === plan.seal,
      changed
    );
  };
  check(req.op === "review" || req.basis === basis, changed);
  const steps = schedule(plan, basis);
  let journal = await port.journal({ basis });
  const view = (): PlanWorkReview => {
    const ok = steps.every((s) => s.view.status === "verified");
    const status = ok
      ? journal?.acceptedAt
        ? "accepted"
        : "review"
      : journal || steps.some((s) => s.view.status !== "ready")
        ? "partial"
        : "ready";
    return {
      basis,
      status,
      directory: folder.folder,
      steps: steps.map((s) => ({ ...s.view })),
      values: plan.values.map((v) => ({
        label: v.label,
        metric: v.metric,
        source: v.source,
        amount: displayAmount(v),
      })),
      caution: plan.caution,
      approvedAt: journal?.approvedAt,
      acceptedAt: ok ? journal?.acceptedAt : undefined,
    };
  };
  const save = async (receipt?: PlanReceipt, accept = false, failure?: PlanFailure) => {
    const files = journal?.files.filter((f) => f.id !== receipt?.id) ?? [];
    if (receipt) files.push(receipt);
    const failures = [...(journal?.failures ?? []), ...(failure ? [failure] : [])].slice(-16);
    const update: PlanProgress = {
      basis,
      scope: plan.scope,
      files,
      failures,
      sequence: (journal?.sequence ?? 0) + 1,
      approvedAt: journal?.approvedAt ?? now(),
      ...(accept ? { acceptedAt: now() } : {}),
    };
    journal = requireItem(await port.journal({ basis, update }), changed);
  };
  const sourceValid = async (part: Part) => {
    for (const e of part.facts) if (!(await port.source(e))) return false;
    return true;
  };
  const verify = async (part: Part, receipt: PlanReceipt) => {
    const bytes = await readResult(folder, part.view.file, receipt);
    if (!bytes) return false;
    if (part.chart) {
      if (!bytes.equals(report(plan.title, plan.period, part.rows))) return false;
      if (!receipt.verifiedAt || req.op === "accept") {
        if (!(await port.render(bytes, part.rows)) && !(await port.render(bytes, part.rows))) return false;
      }
    } else if (!(await verifySheet(bytes, part.rows))) return false;
    if (!receipt.verifiedAt) {
      receipt = { ...receipt, verifiedAt: now() };
      await save(receipt);
    }
    Object.assign(part.view, { status: "verified", hash: receipt.sha256, verifiedAt: receipt.verifiedAt });
    return true;
  };
  const assess = async (part: Part) => {
    const v = part.view;
    if (
      part.chart &&
      steps.some((s) => !s.chart && s.view.status !== "verified" && s.view.status !== "ready")
    )
      return Object.assign(v, { status: "blocked", reason: "明细核对后再汇总" });
    if (!(await sourceValid(part)))
      return Object.assign(v, { status: "blocked", reason: "原件已变化或当前无法复核" });
    const receipt = journal?.files.find((f) => f.id === v.id);
    if (receipt?.origin && (await verify(part, receipt))) return;
    if (receipt?.origin || !(await available(folder, v.file)))
      return Object.assign(v, { status: "uncertain", reason: "文件已变化、被占用或写入中断，未覆盖原文件" });
  };
  for (const part of steps) await assess(part);
  await guard();
  if (req.op === "reveal") {
    const selected = steps.find((s) => s.view.id === req.fileId && s.view.status === "verified");
    check(selected, "只能定位已核验的成果");
    port.reveal(join(folder.folder, selected.view.file));
  } else if (req.op === "accept" && !journal?.acceptedAt) {
    check(view().status === "review", "所有成果核对无误后才能验收");
    await save(undefined, true);
  } else if (req.op === "produce" && !journal?.acceptedAt && steps.some((s) => s.view.status === "ready")) {
    if (!(await port.confirm(view(), plan.body))) return view();
    await guard();
    if (!journal) await save();
    for (const part of steps) {
      const v = part.view;
      if (v.status !== "ready") continue;
      if (part.chart && steps.some((s) => !s.chart && s.view.status !== "verified")) {
        v.status = "blocked";
        v.reason = "明细核对后再汇总";
        continue;
      }
      await guard();
      if (!(await sourceValid(part))) {
        v.status = "blocked";
        v.reason = "原件已变化，已暂停";
        await save(undefined, false, { id: v.id, reason: "source", at: now() });
        continue;
      }
      try {
        const bytes = part.chart ? report(plan.title, plan.period, part.rows) : await sheet(part.rows);
        let receipt: PlanReceipt = { id: v.id, sha256: checksum(bytes) };
        await save(receipt);
        await writeResult(
          folder,
          v.file,
          bytes,
          async (origin) => {
            await port.record(origin);
            receipt = { ...receipt, origin };
            await save(receipt);
          },
          async () => {
            await guard();
            return sourceValid(part);
          }
        );
        if (!(await verify(part, receipt))) {
          v.status = "uncertain";
          v.reason = "实际文件或渲染尚未通过检查";
          await save(undefined, false, { id: v.id, reason: "verification", at: now() });
        }
      } catch {
        await save(undefined, false, { id: v.id, reason: "io", at: now() });
        v.status = "failed";
        v.reason = "本步未核实，继续时将先检查已有文件";
      }
    }
    await guard();
  }
  return view();
}
