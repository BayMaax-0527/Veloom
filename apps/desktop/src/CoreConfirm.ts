import { getActiveLocale, t } from "@veloom/shared/I18nRuntime.js";
import { dialog } from "electron";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import type { MainRuntime } from "./MainRuntime.js";
import type { ConfirmDelivery, ConfirmDeliveryBatch } from "./CoreDelivery.js";
import { deliveryActionLabel, formatConfirmationFields } from "./CoreConfirmFormat.js";

export { deliveryActionLabel, formatConfirmationFields };

export function confirmDelivery(rt: MainRuntime): ConfirmDelivery {
  return (review, window) => confirmBatch(rt)([review], window);
}

export function confirmBatch(rt: MainRuntime): ConfirmDeliveryBatch {
  return async (reviews, window) => {
    const locale = getActiveLocale();
    check(reviews.length && reviews.length <= 8, "请逐项核实授权内容");
    const host = rt.mainWindow;
    check(host && !host.isDestroyed() && host.isVisible() && !rt.isQuitting, "请回到 Veloom 主窗口核对");
    const fields = formatConfirmationFields(reviews, window, locale);
    const date = (s: string) => new Date(s).toLocaleString(locale, { hour12: false });
    const future = Date.parse(window.notBefore) > Date.now() + 1000;
    const action =
      reviews.length > 1
        ? locale === "en-US"
          ? `run these ${reviews.length} actions`
          : "执行这 " + reviews.length + " 项"
        : deliveryActionLabel(reviews[0], locale);
    const when =
      locale === "en-US"
        ? future
          ? t("confirm.dialog.buttonSchedule", undefined, locale)
          : t("confirm.dialog.buttonConfirm", undefined, locale)
        : future
          ? "到时执行"
          : "现在执行";
    const detail = [
      locale === "en-US"
        ? `Authorization valid from ${date(window.notBefore)} to ${date(window.expiresAt)} for this single execution. Any change to content, target, or evidence requires re-review.`
        : "授权从 " +
          date(window.notBefore) +
          " 到 " +
          date(window.expiresAt) +
          "，仅限这一次。内容、目标或依据变化需重审。",
      "",
      ...fields,
    ]
      .join("\n")
      .trim();
    check(!/[\u0000\u202a-\u202e\u2066-\u2069]/u.test(detail), "待审内容有不可见控制符，请先修订");
    const answer = await dialog.showMessageBox(host, {
      type: "warning",
      message: locale === "en-US" ? `Confirm: ${action}?` : "确认" + action + "？",
      detail,
      buttons: [t("confirm.dialog.buttonCancel", undefined, locale), `${when} · ${action}`],
      cancelId: 0,
      defaultId: 0,
      noLink: true,
      normalizeAccessKeys: false,
    });
    return answer.response === 1 && !host.isDestroyed() && host === rt.mainWindow && !rt.isQuitting;
  };
}
