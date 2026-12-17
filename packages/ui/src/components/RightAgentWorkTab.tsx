import { useState } from "react";
import { AlertTriangle, Check, FileText, Bell, BellOff, PencilLine } from "lucide-react";
import type {
  LiteCitation,
  LiteWorkView,
  LiteFactView,
  LiteCardView,
  LiteReplyDraft,
  LiteFilePlan,
  LiteState,
} from "@veloom/shared/LoomLite";
import { type AgentController, unfinished } from "../app/UseProactiveAgent.js";
import { Button } from "../primitives/Button.js";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  DialogDescription,
} from "../primitives/Dialog.js";
import { Input } from "../primitives/Input.js";
import { ViewFilterStrip } from "./ViewFilterStrip.js";
import { FileMenuButton } from "./FileActionMenu.js";
import { MarkdownView } from "./MarkdownView.js";
import { MarkdownEditor } from "./LazyMarkdownEditor.js";
import { AgentDelivery, useDeliveryHistory } from "./AgentDelivery.js";
import styles from "./ProactiveAgentView.module.css";

const date = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const localInput = (at?: number) =>
  at == null ? "" : new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
const progress: Record<LiteState, string> = {
  open: "待处理",
  acknowledged: "已知悉",
  in_progress: "进行中",
  done: "已完成",
  cancelled: "已取消",
};
type Product = LiteReplyDraft | LiteFilePlan;
type Edit =
  | { kind: "work"; work: LiteWorkView }
  | { kind: "fact"; fact: LiteFactView }
  | { kind: "product"; cardId: string; product: Product };
interface Props {
  agent: AgentController;
  refreshSignal: number;
}

function editText(edit: Edit) {
  if (edit.kind === "work") return edit.work.title;
  if (edit.kind === "fact") return edit.fact.text;
  if ("bodyText" in edit.product) return edit.product.bodyText;
  return edit.product.intent.op === "replace_text" ? edit.product.intent.after : "";
}

function EditDialog({ agent, edit, close }: { agent: AgentController; edit: Edit; close(): void }) {
  const initial = editText(edit);
  const [text, setText] = useState(initial);
  const draft = edit.kind === "product" && "bodyText" in edit.product ? edit.product : undefined;
  const [subject, setSubject] = useState(draft?.subject);
  const [when, setWhen] = useState(edit.kind === "work" ? localInput(edit.work.dueAt) : "");
  const [saving, setSaving] = useState(false);
  const title =
    edit.kind === "work"
      ? "编辑工作"
      : edit.kind === "fact"
        ? "更正记忆"
        : draft
          ? "编辑回信"
          : "编辑修订内容";
  const dirty =
    text !== initial ||
    subject !== draft?.subject ||
    when !== (edit.kind === "work" ? localInput(edit.work.dueAt) : "");
  async function save() {
    if (saving || !dirty || !text.trim() || (!!draft && !subject?.trim())) return false;
    setSaving(true);
    const at = when ? new Date(when).getTime() : undefined;
    const saved = await agent.run(
      edit.kind === "work"
        ? {
            op: "update",
            workId: edit.work.id,
            revision: edit.work.revision,
            title: text.trim(),
            ...(when !== localInput(edit.work.dueAt) ? { dueAt: at ?? null } : {}),
          }
        : edit.kind === "fact"
          ? { op: "correct", factId: edit.fact.id, text: text.trim(), validFrom: at }
          : {
              op: "edit",
              cardId: edit.cardId,
              productId: edit.product.id,
              revision: edit.product.revision,
              bodyText: text,
              subject,
            }
    );
    setSaving(false);
    if (saved) close();
    return saved;
  }
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !saving && !dirty) close();
      }}
    >
      <DialogContent size={edit.kind === "product" ? "lg" : "md"}>
        <DialogHeader showClose={!saving && !dirty}>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {edit.kind === "fact"
              ? "更新适用范围内的判断，并重新核对相关工作。"
              : edit.kind === "work"
                ? "保存后同步更新工作和提醒。"
                : "仅保存草稿，实际执行需要另行确认。"}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <div className={styles.stack}>
            {draft && (
              <label htmlFor="agent-subject">
                主题
                <Input id="agent-subject" value={subject} onChange={(e) => setSubject(e.target.value)} />
              </label>
            )}
            {edit.kind === "work" ? (
              <label htmlFor="agent-title">
                工作内容
                <Input
                  id="agent-title"
                  aria-label="工作内容"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                />
              </label>
            ) : edit.kind === "fact" ? (
              <textarea
                aria-label="更正内容"
                className={styles.note}
                rows={5}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            ) : (
              <div className={styles.editor}>
                <MarkdownEditor
                  compact
                  initialMode="edit"
                  value={initial}
                  documentTitle={title}
                  managed={{
                    manualSave: true,
                    id: edit.cardId + ":" + edit.product.id,
                    dirty,
                    saving,
                    change: setText,
                    flush: save,
                    actions: [],
                    titleInput: null,
                    preview: (body) => <MarkdownView passive content={body} />,
                  }}
                />
              </div>
            )}
            {edit.kind !== "product" && (
              <label htmlFor="agent-date">
                {edit.kind === "fact" ? "生效时间（可选）" : "截止时间（可选）"}
                <Input
                  id="agent-date"
                  type="datetime-local"
                  value={when}
                  onChange={(e) => setWhen(e.target.value)}
                />
              </label>
            )}
            {agent.error && (
              <div role="alert" className={styles.warning}>
                {agent.error}
              </div>
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button onClick={close} disabled={saving}>
            取消
          </Button>
          <Button
            variant="primary"
            onClick={() => void save()}
            loading={saving}
            disabled={!dirty || !text.trim() || (!!draft && !subject?.trim())}
          >
            保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Sources({ list }: { list: LiteCitation[] }) {
  const [chosen, setOpen] = useState<LiteCitation>();
  const open =
    chosen &&
    list.find(
      (r) => r.originalId === chosen.originalId && r.quote === chosen.quote && r.text === chosen.text
    );
  const index = open?.quote && open.text ? open.text.indexOf(open.quote) : -1;
  return (
    <>
      {list.map((c, i) => (
        <blockquote key={c.originalId + ":" + i} className={styles.source}>
          <div className={styles.meta}>
            {c.title || "原始记录"}
            {c.at && <time>{date.format(c.at)}</time>}
          </div>
          {c.quote && <div>{c.quote}</div>}
          {c.text && (
            <Button size="sm" variant="ghost" onClick={() => setOpen(c)}>
              查看原文
            </Button>
          )}
        </blockquote>
      ))}
      {open && (
        <Dialog open onOpenChange={() => setOpen(undefined)}>
          <DialogContent size="lg">
            <DialogHeader>
              <DialogTitle>{open.title || "原始记录"}</DialogTitle>
              <DialogDescription>{open.at ? date.format(open.at) : "原文依据"}</DialogDescription>
            </DialogHeader>
            <DialogBody>
              <div className={styles.copy}>
                {open.quote && index >= 0 ? (
                  <>
                    {open.text?.slice(0, index)}
                    <mark>{open.quote}</mark>
                    {open.text?.slice(index + open.quote.length)}
                  </>
                ) : (
                  open.text
                )}
              </div>
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function Advice({ card, agent }: { card: LiteCardView; agent: AgentController }) {
  const { advice, chosenOptionId } = card.facets;
  const available = card.state === "open" || card.state === "prepared";
  return (
    <>
      {advice?.summary && <MarkdownView passive content={advice.summary} />}
      {advice?.options?.map((o) => (
        <button
          type="button"
          key={o.id}
          className={styles.option}
          aria-pressed={o.id === chosenOptionId}
          disabled={!!agent.pending || !available || o.id === chosenOptionId}
          onClick={() => void agent.run({ op: "choose", cardId: card.id, optionId: o.id })}
        >
          <span>{o.title}</span>
          {o.id === chosenOptionId ? <Check size={16} aria-label="已选择" /> : <small>选择</small>}
        </button>
      ))}
      {!!advice?.options?.length && available && (
        <small className={styles.meta}>选择后更新方案，文件和回信需另行确认。</small>
      )}
      {!!advice?.steps?.length && (
        <ol>
          {advice.steps.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ol>
      )}
    </>
  );
}

function Products({
  card,
  items,
  edit,
  agent,
  refreshSignal,
}: Props & { card: LiteCardView; items: Product[]; edit: (e: Edit) => void }) {
  const current = card.state === "open" || card.state === "prepared";
  const history = useDeliveryHistory(refreshSignal, agent.refresh, card.id);
  return (
    <>
      {items.map((p) => {
        const draft = "bodyText" in p;
        const rewrite = !draft && p.intent.op === "replace_text" ? p.intent : undefined;
        const attachmentNames = draft
          ? p.attachmentRefs?.map(
              (ref) => card.citations.find((c) => c.originalId === ref)?.title || "待核实附件"
            )
          : [];
        return (
          <section key={p.id} className={styles.product}>
            <h3>{draft ? p.subject : p.title || "文件修订"}</h3>
            {draft ? (
              <>
                {p.recipient && (
                  <div className={styles.meta}>
                    收件人 <bdi>{p.recipient}</bdi>
                  </div>
                )}
                <div className={styles.copy}>{p.bodyText}</div>
                {attachmentNames?.map((name, i) => (
                  <div key={i} className={styles.inline}>
                    <FileText size={14} />
                    {name}
                  </div>
                ))}
              </>
            ) : (
              <>
                {rewrite ? (
                  <div className="lc-delivery-copy" role="group" aria-label="文件修改对比">
                    <del>{rewrite.before}</del>
                    <ins>{rewrite.after}</ins>
                  </div>
                ) : (
                  p.preview && <MarkdownView passive content={p.preview} />
                )}
                {!p.verified && (
                  <div className={styles.warning} role="alert">
                    {p.error || "尚未完成文件核验"}
                  </div>
                )}
                {p.optionId && p.optionId !== card.facets.chosenOptionId && (
                  <div className={styles.meta}>选定对应方案后才可应用</div>
                )}
              </>
            )}
            <div className={styles.inline}>
              {current && (draft || rewrite) && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={!!agent.pending}
                  onClick={() => edit({ kind: "product", product: p, cardId: card.id })}
                >
                  <PencilLine size={13} />
                  编辑
                </Button>
              )}
              <AgentDelivery
                key={p.id}
                product={p}
                card={card}
                history={history}
                disabled={!!agent.pending}
              />
            </div>
          </section>
        );
      })}
    </>
  );
}

function AgentDetails({ agent, refreshSignal }: Props) {
  const { card, work, run } = agent;
  const [section, setSection] = useState<string>();
  const [editing, edit] = useState<Edit>();
  const f = card?.facets;
  const stale = card?.state === "superseded" || card?.state === "dismissed";
  const citations = [...(card?.citations ?? []), ...(work?.citations ?? []), ...(f?.advice?.evidence ?? [])];
  const originals = [
    ...new Map(citations.reverse().map((c) => [c.originalId + "\n" + (c.quote ?? ""), c])).values(),
  ];
  const hasSources = !!(originals.length || card?.facts.length);
  const choices = [
    ...(work || f?.advice ? [{ id: "advice", label: f?.advice ? "建议" : "进展" }] : []),
    ...(f?.filePlans?.length ? [{ id: "file", label: "文件", count: f.filePlans.length }] : []),
    ...(f?.replyDrafts?.length ? [{ id: "draft", label: "回信", count: f.replyDrafts.length }] : []),
    ...(hasSources ? [{ id: "basis", label: card?.facts.length ? "记忆与依据" : "依据" }] : []),
  ];
  const selected =
    choices.find((c) => c.id === section)?.id ??
    (card?.facets.memoryInspect?.length && !work && hasSources ? "basis" : choices[0]?.id);
  const risk = f?.sensitive || work?.sensitive;
  if (!work && !card)
    return <div className={styles.empty}>{agent.view ? "当前范围内没有这项工作" : "正在读取…"}</div>;
  const update = (change: { progress?: LiteState; muted?: boolean }) =>
    work && void run({ op: "update", revision: work.revision, workId: work.id, ...change });
  return (
    <div className={"lc " + styles.panel}>
      <div className={styles.top}>
        <div className={styles.inline}>
          <span>
            {stale
              ? "历史版本"
              : work && !unfinished(work)
                ? progress[work.progress]
                : card?.statusBadge || (work && progress[work.progress])}
          </span>
          <span className={styles.meta}>
            {work?.dueLabel || card?.dueLabel || (work?.dueAt && date.format(work.dueAt))}
          </span>
        </div>
        {!stale && (work || card?.state === "open" || card?.state === "prepared") && (
          <FileMenuButton
            label="更多工作操作"
            className="vl-icon-button"
            items={[
              ...(work
                ? [
                    { label: "编辑工作", run: () => edit({ kind: "work", work }) },
                    {
                      label: work.muted ? "恢复提醒" : "静音提醒",
                      icon: work.muted ? <Bell size={14} /> : <BellOff size={14} />,
                      run: () => update({ muted: !work.muted }),
                    },
                    ...(unfinished(work)
                      ? [{ label: "取消工作", run: () => update({ progress: "cancelled" }), danger: true }]
                      : []),
                  ]
                : []),
              ...(card && (card.state === "open" || card.state === "prepared")
                ? [
                    {
                      label: card.workId ? "忽略卡片并静音工作" : "忽略这张卡片",
                      run: async () => {
                        if (await run({ op: "dismiss", cardId: card.id })) agent.focus();
                      },
                    },
                  ]
                : []),
            ]}
          />
        )}
      </div>
      <h2>{work?.title || card?.title}</h2>
      {risk && (
        <div className={styles.warning} role="alert">
          <AlertTriangle size={15} />
          可能含敏感信息，请核对外发范围。{risk}
        </div>
      )}
      {choices.length > 1 && (
        <ViewFilterStrip
          ariaLabel="工作内容"
          items={choices.map((c) => ({ ...c, active: selected === c.id, onSelect: () => setSection(c.id) }))}
        />
      )}
      <div className={styles.body} key={selected}>
        {(selected === "advice" || !selected) && (
          <>
            {work?.note && <div className={styles.copy}>{work.note}</div>}
            {card?.preparedSummary && !f?.advice?.summary && <div>{card.preparedSummary}</div>}
            {work?.paths.map((p) => (
              <div key={p} className={styles.inline}>
                <FileText size={14} />
                {p}
              </div>
            ))}
            {card && <Advice card={card} agent={agent} />}
          </>
        )}
        {selected === "basis" && (
          <>
            {card?.facts.map((fact) => (
              <section key={fact.id} className={styles.product}>
                <div>{fact.text}</div>
                <div className={styles.meta}>
                  适用期 {date.format(fact.validFrom)} 起
                  {fact.invalidAt && "，至 " + date.format(fact.invalidAt)}
                </div>
                <div className={styles.meta}>
                  {date.format(fact.createdAt)} 记录
                  {fact.recordedUntil && "，于 " + date.format(fact.recordedUntil) + " 更新"}
                </div>
                <Sources list={fact.citations} />
                {!stale && !fact.recordedUntil && (
                  <div className={styles.inline}>
                    <Button size="sm" disabled={!!agent.pending} onClick={() => edit({ kind: "fact", fact })}>
                      更正记忆
                    </Button>
                    {fact.ownerCorrection && (
                      <Button
                        size="sm"
                        disabled={!!agent.pending}
                        onClick={() => void run({ op: "undo", factId: fact.id })}
                      >
                        撤销更正
                      </Button>
                    )}
                  </div>
                )}
              </section>
            ))}
            <Sources
              list={originals.filter(
                (c) =>
                  !card?.facts.some((fact) =>
                    fact.citations.some((r) => r.originalId === c.originalId && r.quote === c.quote)
                  )
              )}
            />
          </>
        )}
        {card && selected === "file" && (
          <Products
            card={card}
            agent={agent}
            refreshSignal={refreshSignal}
            items={f?.filePlans ?? []}
            edit={edit}
          />
        )}
        {card && selected === "draft" && (
          <Products
            card={card}
            agent={agent}
            refreshSignal={refreshSignal}
            items={f?.replyDrafts ?? []}
            edit={edit}
          />
        )}
      </div>
      {agent.error && (
        <div className={styles.warning} role="alert">
          {agent.error}
        </div>
      )}
      {work && !stale && (
        <div className={styles.actions}>
          <Button
            size="sm"
            disabled={!!agent.pending}
            onClick={() => update({ progress: unfinished(work) ? "done" : "open" })}
          >
            {unfinished(work) ? (
              <>
                <Check size={14} />
                标记完成
              </>
            ) : (
              "重新打开"
            )}
          </Button>
        </div>
      )}
      {editing && <EditDialog agent={agent} edit={editing} close={() => edit(undefined)} />}
    </div>
  );
}

export function RightAgentWorkTab(props: Props) {
  const { work, card } = props.agent;
  return <AgentDetails key={card?.id ?? work?.id ?? "none"} {...props} />;
}
