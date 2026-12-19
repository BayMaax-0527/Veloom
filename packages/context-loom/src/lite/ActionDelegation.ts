import { mailAddress } from "./ActionAddress.js";
import { z } from "zod";

const field = z.string().trim().min(1).max(512);
const instant = z.iso.datetime({ offset: true });

const common = {
  quiet: z.literal(true).optional(),
  scope: field,
  condition: field,
  startsAt: instant,
  expiresAt: instant,
  trigger: z.enum(["time", "event", "combined"]),
  standingEvidence: field.optional(),
  windows: z.array(z.strictObject({ start: instant, end: instant })).max(366),
};
// Only accepted in the dedicated setting of a standalone owner turn. It is never
// a card facet, evidence field, model tool permission or renderer delivery command.
export const delegationSetting = z.strictObject({
  op: z.literal("delegation"),
  action: z.enum(["grant", "revoke", "list"]),
  id: z.uuid().optional(),
  grant: z
    .discriminatedUnion("operation", [
      z.strictObject({
        operation: z.literal("compose_and_send_mail"),
        from: field,
        to: field,
        checkSenders: z.array(field).optional(),
        checkRecipients: z.array(field).min(1).optional(),
        ...common,
      }),
      z.strictObject({ operation: z.literal("replace_file_text"), project: field, path: field, ...common }),
    ])
    .optional(),
});
export type DelegationSetting = z.infer<typeof delegationSetting>;
export type Grant = NonNullable<DelegationSetting["grant"]>;
export type MailMandate = Extract<Grant, { operation: "compose_and_send_mail" }>;
export type FileMandate = Extract<Grant, { operation: "replace_file_text" }>;

export function destination(grant: Grant) {
  return grant.operation === "compose_and_send_mail"
    ? mailAddress(grant.from) + " → " + mailAddress(grant.to)
    : grant.project + " / " + grant.path;
}

export const delegationInstruction = [
  "本人本轮单独明确委托持续自行撰写并自动发邮件时，仅用顶层 setting，省略 workOps、成果和记忆。不要声称已发送。",
  "{op:'delegation',action:'grant',grant:{operation:'compose_and_send_mail',from:发件邮箱,to:唯一收件邮箱,scope:内容范围原话,condition:执行条件原话,startsAt,expiresAt,trigger:'time'|'event'|'combined',windows:[{start,end}]}}。仅当本人明确要求全程静默时附 grant.quiet:true，静默不产生额外权限。时间均为带时区ISO，结束不含该时刻。逐期列出本人授权的时间窗口，每期至多发送一次。纯事件用空窗口数组，每个满足条件的新事件至多发送一次。时间与事件组合用combined，默认每期必须有新事件。仅当本人明确同意同一批准在整个委托期沿用时，可附 standingEvidence，逐字引用本人允许沿用的原话。",
  "本人条件需要检查指定来信时，grant.checkSenders 列出本人原话里的确切邮箱（默认收件人），仅核实发件账号的收件箱。条件涉及本人是否已回复、已发送等时，须另用 grant.checkRecipients 列出本人原话中要在同账号已发送箱核对的确切收件邮箱，其他情况省略。只有纯定时、完全不依赖任何来信时可给空数组。所需信箱或对象不明确先询问。账号及对象须由本人提供完整邮箱。仅支持纯正文，不附文件、不抄送。范围、条件或期限不明先问。只关注、起草、发送已审内容仍走原工作或审阅流程，禁止登记动态发信。",
  "本人本轮明确委托持续自动更新已授权项目内指定文件时，同样只用 setting，grant.operation 改为 replace_file_text，去掉 from、to，改用 project:原话中的唯一项目名 和 path:原话中的完整项目内相对路径。仅限对 md、txt、rst、docx、pptx 文件逐期做一次明确范围内的精准文本替换，不改其他内容。只要求建议、草稿、单次修改或审批后再改时禁止登记。",
  "本人查询持续委托用 {op:'delegation',action:'list'}。撤销用 {op:'delegation',action:'revoke',id:本人提供的委托编号}；未指定编号时省略id，仅当本范围只有一项委托时可撤销。",
].join("\n");
