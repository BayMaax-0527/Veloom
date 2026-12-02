import React, { useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Send, Wand2 } from "lucide-react";
import type { LoomNoteMeta, ProjectRecord } from "../../../shared/src/types.js";

const actions = [
  {
    id: "todo_doc", label: "生成行动待办清单", filename: "待办清单-{日期}.md",
    instruction: "提取并去重显式待办、承诺、阻塞和待决策事项。按 P0 紧急推进、P1 本周跟进、P2 待观察分组，使用 Markdown 复选框，每项标出来源。",
  },
  {
    id: "todo_execute", label: "拆解并推进待办", filename: null,
    instruction: "挑出最值得推进的 3–5 项，逐项注明来源、下一步和需要谁确认。区分 AI 能直接交付、可以先起草和需要人工沟通的事项，为第一项可代办任务给出初稿。",
  },
  {
    id: "weekly_report", label: "起草进展汇报 / 周报", filename: "进展汇报-{日期}.md",
    instruction: "按我的表达习惯起草进展汇报，写明核心进展、关键决策、风险和下阶段计划，给出事实与数据的来源。",
  },
  {
    id: "proposal_draft", label: "起草推进方案", filename: "方案草稿-{日期}.md",
    instruction: "结合目标、约束和已有判断，起草包含背景、目标、关键路径、风险预案与待确认问题的推进方案。",
  },
  {
    id: "comm_draft", label: "起草邮件 / 同步提纲", filename: "沟通草稿-{日期}.md",
    instruction: "按我的沟通口径起草邮件、会议议程或同步提纲，并在对话中列出要点。把沟通稿保留为草稿供我审阅。",
  },
  {
    id: "mindmap_playbook", label: "生成行动脑图", filename: "行动剧本-{日期}.mindmap.json",
    instruction: "将核心目标、关键任务和检查点拆成符合 Veloom MindMap JSON 格式的行动脑图，供我审阅并关联到定时任务。",
  },
  {
    id: "tidy", label: "梳理脉络", filename: null,
    instruction: "找出应补充、合并或精简的记录，在对话中列出建议及对应来源。",
  },
] as const;

interface Props {
  loomName: string;
  loomDir: string;
  currentNote: LoomNoteMeta | null;
  project: ProjectRecord | null;
  disabled: boolean;
  onChoose: (prompt: string, execute: boolean) => void;
}

export function LoomDriveDialog({ loomName, loomDir, currentNote, project, disabled, onChoose }: Props) {
  const [open, setOpen] = useState(false);
  const [actionId, setActionId] = useState<string>(actions[0].id);
  const [scope, setScope] = useState<"current" | "all">("all");
  const [extra, setExtra] = useState("");
  const action = actions.find((item) => item.id === actionId) ?? actions[0];
  const filename = action.filename?.replace("{日期}", new Date().toLocaleDateString("sv-SE"));
  const destination = filename
    ? `${project ? `项目「${project.name}」` : "选择项目后写入项目空间"} / ${filename}`
    : project ? `项目「${project.name}」的对话` : "选择项目后的对话";

  function choose(execute: boolean) {
    const reference = scope === "current" && currentNote
      ? `调用 veloom_loom_read_note 读取 ${JSON.stringify(currentNote.relativePath)}（${currentNote.title}）。引用范围限于该专题与总纲。`
      : "从总纲与索引定位相关专题，再用 veloom_loom_read_note 读取需要引用的原文。";
    const prompt = [
      `请先调用 veloom_loom_read_summary 核对脉络「${loomName}」的目录 ${loomDir}，以其中的真实记录为依据。${reference}`,
      action.instruction,
      filename ? `将结果写入${project ? `项目「${project.name}」（${project.path}）` : "接下来选择的项目"}中的文件 ${filename}。` : "在对话中给出结果。",
      extra.trim() ? `补充要求：${extra.trim()}` : "",
    ].filter(Boolean).join("\n\n");
    setOpen(false);
    onChoose(prompt, execute);
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => {
      if (next) {
        setActionId(actions[0].id);
        setScope(currentNote ? "current" : "all");
        setExtra("");
      }
      setOpen(next);
    }}>
      <Dialog.Trigger asChild>
        <button type="button" className="vl-capsule-pill vl-capsule-primary" disabled={disabled}>
          <Wand2 size={15} /><span>提取与产出</span>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="vl-dialog-overlay" />
        <Dialog.Content className="vl-dialog-content loom-drive-dialog">
          <Dialog.Title className="vl-dialog-title">提取与产出</Dialog.Title>
          <Dialog.Description className="vl-dialog-desc">从「{loomName}」中选择要引用的记录。</Dialog.Description>
          <label className="sched-field">
            <span className="sched-label">要做什么</span>
            <select className="text-input" value={actionId} onChange={(event) => setActionId(event.target.value)}>
              {actions.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
          <p className="loom-drive-instruction">{action.instruction}</p>
          <fieldset className="loom-scope">
            <legend className="sched-label">引用范围</legend>
            {currentNote && (
              <label>
                <input type="radio" name="loom-output-scope" checked={scope === "current"} onChange={() => setScope("current")} />
                <span>当前专题与总纲 <strong>{currentNote.title}</strong></span>
              </label>
            )}
            <label>
              <input type="radio" name="loom-output-scope" checked={scope === "all"} onChange={() => setScope("all")} />
              <span>整套脉络 <small>总纲、索引与相关专题</small></span>
            </label>
          </fieldset>
          <div className="sched-field">
            <span className="sched-label">产出去向</span>
            <span className="loom-destination">{destination}</span>
          </div>
          <label className="sched-field">
            <span className="sched-label">补充要求（可选）</span>
            <textarea className="sched-textarea" rows={2} value={extra} onChange={(event) => setExtra(event.target.value)}
              placeholder="例如，仅整理本周需要我确认的事项" />
          </label>
          <div className="vl-dialog-footer">
            <Dialog.Close asChild><button type="button" className="btn-ghost">取消</button></Dialog.Close>
            <button type="button" className="btn-ghost" onClick={() => choose(false)}>填入完整对话</button>
            <button type="button" className="btn-primary" disabled={!project} title={!project ? "先选择一个项目即可执行" : undefined} onClick={() => choose(true)}>
              <Send size={13} /><span>立即执行</span>
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
