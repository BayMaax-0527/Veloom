import type { DeliveryReview } from "@veloom/shared/LoomDelivery.js";

function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "";
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
}

export function deliveryActionLabel(review: DeliveryReview): string {
  if (review.channel === "calendar_write") return "写入 macOS 系统日历";
  if (review.channel === "plugin_cli" || review.channel === "plugin_mcp") {
    return review.pluginActionLabel || "调用插件发送";
  }
  return review.kind === "draft" ? "发送邮件" : "修改文件";
}

export function formatConfirmationFields(
  reviews: readonly DeliveryReview[],
  window: { onlyIfPending?: true }
): string[] {
  const isPlugin = (review: DeliveryReview) =>
    review.channel === "plugin_cli" || review.channel === "plugin_mcp";
  const isCalendar = (review: DeliveryReview) => review.channel === "calendar_write";

  return reviews.flatMap((review, index) => {
    const attachments = review.attachmentNames;
    return [
      "第 " + (index + 1) + " 项 · " + deliveryActionLabel(review),
      ...(window.onlyIfPending
        ? [
            "仅当到时核实该收件人仍未提交「" +
              review.pendingSubject +
              "」才发送。缺证、改期或内容变化均不发。",
          ]
        : []),
      ...(review.risk ? ["请核实披露与风险　" + review.risk] : []),
      ...(isCalendar(review)
        ? [
            "目标账号　" + (review.calendarMeta?.account || review.from),
            "目标日历　" + (review.calendarMeta?.calendarTitle || review.target),
            "日程标题　" + review.subject,
            "起止时间　" +
              (review.calendarMeta
                ? `${review.calendarMeta.startIso} 至 ${review.calendarMeta.endIso}${review.calendarMeta.allDay ? "（全天）" : ""}`
                : "见下方详情"),
            ...(review.calendarMeta?.timezone ? ["时区　" + review.calendarMeta.timezone] : []),
            ...(review.calendarMeta?.location ? ["地点　" + review.calendarMeta.location] : []),
            ...(review.calendarMeta?.duplicateRisk
              ? ["重复与冲突风险　" + review.calendarMeta.duplicateRisk]
              : []),
            review.calendarMeta?.syncNote ||
              "仅创建本人日程，不自动发送参会邀请；如该日历已开启云端同步，变更将同步至云端。",
            "",
            review.body,
          ]
        : isPlugin(review) && review.pluginTaskMeta
          ? [
              "任务动作　" + (review.pluginActionLabel || "创建外部任务"),
              "插件账户　" + review.from,
              "任务标题　" + review.pluginTaskMeta.title,
              ...(review.pluginTaskMeta.assignee ? ["负责人　" + review.pluginTaskMeta.assignee] : []),
              ...(review.pluginTaskMeta.dueAt ? ["截止时间　" + review.pluginTaskMeta.dueAt] : []),
              ...(review.pluginTaskMeta.listName ? ["目标清单　" + review.pluginTaskMeta.listName] : []),
              "提交后无法从此处撤回。插件响应仅确认受理，最终任务状态请在目标平台核对。",
            ]
          : isPlugin(review)
            ? [
                "插件账户　" + review.from,
                "接收对象　" + review.target,
                "提交后无法从此处撤回。插件响应只能确认受理，最终结果请在目标平台核对。",
                "",
                review.body,
              ]
            : review.kind === "draft"
              ? [
                  "发件账户　" + review.from,
                  "主收件人　" + review.target,
                  ...(review.cc?.length ? ["抄送（Cc）　" + review.cc.join("、")] : []),
                  "主题　" + review.subject,
                  review.thread ? "原邮件　" + review.thread : "独立发信",
                  ...(attachments?.length
                    ? attachments.map((name, i) => {
                        const version = review.attachmentVersions?.[i];
                        const sizeLabel = formatAttachmentSize(review.attachmentSizes?.[i]);
                        return (
                          "附件　" +
                          name +
                          (sizeLabel ? `（${sizeLabel}）` : "") +
                          (version ? "　版本 " + version.slice(0, 12) : "")
                        );
                      })
                    : ["无附件。"]),
                  review.cc?.length
                    ? "仅向上述主收件人与抄送人发信（不支持密送）。提交后不能撤回。"
                    : "无抄送或密送。提交后不能撤回。",
                  "",
                  review.body,
                ]
              : ["文件　" + review.target, "修改前的原件会移入系统废纸篓。", "", review.body]),
      "",
    ];
  });
}
