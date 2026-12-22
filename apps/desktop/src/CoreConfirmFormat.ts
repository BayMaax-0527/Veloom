import { getActiveLocale, t, type VeloomLocale } from "@veloom/shared/I18nRuntime.js";
import type { DeliveryReview } from "@veloom/shared/LoomDelivery.js";

function formatAttachmentSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "";
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
}

export function deliveryActionLabel(review: DeliveryReview, locale?: VeloomLocale): string {
  const active = locale ?? getActiveLocale();
  if (review.channel === "calendar_write") return t("confirm.action.calendarWrite", undefined, active);
  if (review.channel === "plugin_cli" || review.channel === "plugin_mcp") {
    return review.pluginActionLabel || t("confirm.action.pluginSend", undefined, active);
  }
  return review.kind === "draft"
    ? t("confirm.action.sendMail", undefined, active)
    : t("confirm.action.editFile", undefined, active);
}

export function formatConfirmationFields(
  reviews: readonly DeliveryReview[],
  window: { onlyIfPending?: true },
  locale?: VeloomLocale
): string[] {
  const active = locale ?? getActiveLocale();
  const isPlugin = (review: DeliveryReview) =>
    review.channel === "plugin_cli" || review.channel === "plugin_mcp";
  const isCalendar = (review: DeliveryReview) => review.channel === "calendar_write";
  const sep = active === "en-US" ? ", " : "、";

  return reviews.flatMap((review, index) => {
    const attachments = review.attachmentNames;
    return [
      t("confirm.itemHeader", { index: index + 1, action: deliveryActionLabel(review, active) }, active),
      ...(window.onlyIfPending
        ? [t("confirm.onlyIfPending", { subject: review.pendingSubject ?? "" }, active)]
        : []),
      ...(review.risk ? [t("confirm.riskPrefix", { risk: review.risk }, active)] : []),
      ...(isCalendar(review)
        ? [
            t("confirm.calendar.account", { value: review.calendarMeta?.account || review.from }, active),
            t(
              "confirm.calendar.calendar",
              { value: review.calendarMeta?.calendarTitle || review.target },
              active
            ),
            t("confirm.calendar.title", { value: review.subject }, active),
            t(
              "confirm.calendar.time",
              {
                value: review.calendarMeta
                  ? `${review.calendarMeta.startIso}${active === "en-US" ? " → " : " 至 "}${review.calendarMeta.endIso}${review.calendarMeta.allDay ? t("confirm.calendar.allDay", undefined, active) : ""}`
                  : t("confirm.calendar.seeBelow", undefined, active),
              },
              active
            ),
            ...(review.calendarMeta?.timezone
              ? [t("confirm.calendar.timezone", { value: review.calendarMeta.timezone }, active)]
              : []),
            ...(review.calendarMeta?.location
              ? [t("confirm.calendar.location", { value: review.calendarMeta.location }, active)]
              : []),
            ...(review.calendarMeta?.duplicateRisk
              ? [t("confirm.calendar.duplicateRisk", { value: review.calendarMeta.duplicateRisk }, active)]
              : []),
            review.calendarMeta?.syncNote || t("confirm.calendar.defaultSyncNote", undefined, active),
            "",
            review.body,
          ]
        : isPlugin(review) && review.pluginTaskMeta
          ? [
              t(
                "confirm.plugin.taskAction",
                {
                  value: review.pluginActionLabel || t("confirm.plugin.defaultTaskAction", undefined, active),
                },
                active
              ),
              t("confirm.plugin.account", { value: review.from }, active),
              t("confirm.plugin.taskTitle", { value: review.pluginTaskMeta.title }, active),
              ...(review.pluginTaskMeta.assignee
                ? [t("confirm.plugin.assignee", { value: review.pluginTaskMeta.assignee }, active)]
                : []),
              ...(review.pluginTaskMeta.dueAt
                ? [t("confirm.plugin.dueAt", { value: review.pluginTaskMeta.dueAt }, active)]
                : []),
              ...(review.pluginTaskMeta.listName
                ? [t("confirm.plugin.listName", { value: review.pluginTaskMeta.listName }, active)]
                : []),
              t("confirm.plugin.taskWarning", undefined, active),
            ]
          : isPlugin(review)
            ? [
                t("confirm.plugin.account", { value: review.from }, active),
                t("confirm.plugin.target", { value: review.target }, active),
                ...(review.pluginTargetMeta?.chatId
                  ? [
                      active === "en-US"
                        ? `Chat ID: ${review.pluginTargetMeta.chatId}`
                        : `目标群 ID　${review.pluginTargetMeta.chatId}`,
                    ]
                  : []),
                ...(review.pluginTargetMeta?.identityKind &&
                review.pluginTargetMeta.identityKind !== "unknown"
                  ? [
                      active === "en-US"
                        ? `Sender identity: ${review.pluginTargetMeta.identityKind === "bot" ? "Bot" : "Personal"}`
                        : `发送身份　${review.pluginTargetMeta.identityKind === "bot" ? "机器人身份" : "个人身份"}`,
                    ]
                  : []),
                ...(review.pluginTargetMeta?.originSnippet
                  ? [
                      active === "en-US"
                        ? `Origin message: ${review.pluginTargetMeta.originSnippet}`
                        : `来源消息　${review.pluginTargetMeta.originSnippet}`,
                    ]
                  : []),
                t("confirm.plugin.sendWarning", undefined, active),
                "",
                review.body,
              ]
            : review.kind === "draft"
              ? [
                  t("confirm.mail.from", { value: review.from }, active),
                  t("confirm.mail.to", { value: review.target }, active),
                  ...(review.cc?.length
                    ? [t("confirm.mail.cc", { value: review.cc.join(sep) }, active)]
                    : []),
                  t("confirm.mail.subject", { value: review.subject }, active),
                  review.thread
                    ? t("confirm.mail.thread", { value: review.thread }, active)
                    : t("confirm.mail.standalone", undefined, active),
                  ...(attachments?.length
                    ? attachments.map((name, i) => {
                        const version = review.attachmentVersions?.[i];
                        const sizeLabel = formatAttachmentSize(review.attachmentSizes?.[i]);
                        const sizePart = sizeLabel
                          ? active === "en-US"
                            ? ` (${sizeLabel})`
                            : `（${sizeLabel}）`
                          : "";
                        const versionPart = version
                          ? t("confirm.mail.version", { hash: version.slice(0, 12) }, active)
                          : "";
                        return t(
                          "confirm.mail.attachment",
                          { value: `${name}${sizePart}${versionPart}` },
                          active
                        );
                      })
                    : [t("confirm.mail.noAttachments", undefined, active)]),
                  review.cc?.length
                    ? t("confirm.mail.ccFooter", undefined, active)
                    : t("confirm.mail.noCcFooter", undefined, active),
                  "",
                  review.body,
                ]
              : [
                  t("confirm.file.target", { value: review.target }, active),
                  t("confirm.file.trashNote", undefined, active),
                  "",
                  review.body,
                ]),
      "",
    ];
  });
}
