import { dialog } from "electron";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";
import type { MainRuntime } from "./MainRuntime.js";
import type { ConfirmDelivery, ConfirmDeliveryBatch } from "./CoreDelivery.js";

export function confirmDelivery(rt: MainRuntime): ConfirmDelivery {
  return (review, window) => confirmBatch(rt)([review], window);
}

export function confirmBatch(rt: MainRuntime): ConfirmDeliveryBatch {
  return async (reviews, window) => {
    check(reviews.length && reviews.length <= 8, "请逐项核实授权内容");
    const host = rt.mainWindow;
    check(host && !host.isDestroyed() && host.isVisible() && !rt.isQuitting, "请回到 Veloom 主窗口核对");
    const fields = reviews.flatMap((review, index) => [
      "第 " + (index + 1) + " 项 · " + (review.kind === "draft" ? "发送邮件" : "修改文件"),
      ...(window.onlyIfPending
        ? [
            "仅当到时核实该收件人仍未提交「" +
              review.pendingSubject +
              "」才发送。缺证、改期或内容变化均不发。",
          ]
        : []),
      ...(review.risk ? ["请核实披露范围　" + review.risk] : []),
      ...(review.kind === "draft"
        ? [
            "发件账户　" + review.from,
            "唯一收件人　" + review.target,
            "主题　" + review.subject,
            "原邮件　" + review.thread,
            "无抄送、密送或附件。提交后不能撤回。",
            "",
            review.body,
          ]
        : ["文件　" + review.target, "修改前的原件会移入系统废纸篓。", "", review.body]),
      "",
    ]);
    const date = (s: string) => new Date(s).toLocaleString("zh-CN", { hour12: false });
    const future = Date.parse(window.notBefore) > Date.now() + 1000;
    const action =
      reviews.length > 1
        ? "执行这 " + reviews.length + " 项"
        : reviews[0].kind === "draft"
          ? "发送邮件"
          : "应用修改";
    const when = future ? "到时执行" : "现在执行";
    const detail = [
      "授权从 " +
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
      message: "确认" + action + "？",
      detail,
      buttons: ["取消", when + " · " + action],
      cancelId: 0,
      defaultId: 0,
      noLink: true,
      normalizeAccessKeys: false,
    });
    return answer.response === 1 && !host.isDestroyed() && host === rt.mainWindow && !rt.isQuitting;
  };
}
