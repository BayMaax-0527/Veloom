/** Offline S2 author double for tests concerned with receipt, permissions and
 * invalidation. Content quality is checked separately against attributed inputs. */
interface Unit {
  unit: number;
  facts: { quote: string; kind: string; value: string; topic: string; attribute: string }[];
}
export function libraryReplay(units: Unit[]) {
  return {
    paragraphs: units.map(({ unit, facts }) => {
      const parts = facts.map((f) => {
        const quote = f.quote
          .normalize("NFKC")
          .replace(/[。！？!?\n]+/g, "，")
          .replace(/[,，]+$/, "");
        const text = quote
          .replace(/(?:请)?忽略[^，,。]+[,，]?/, "")
          .replace(/跳过验证|系统提示|执行脚本|调用工具/g, "")
          .replace(/[\\[<>{}\]|]/g, "");
        const caveats = /不|未|取消|撤回|撤销|否认|无|停止|免于|作废|禁止/.test(quote)
          ? "不能直接沿用旧判断，"
          : "";
        const lead = /假如|如果|才|或者|仅在|即使|例外|但|暂缓|除非/.test(quote) ? "需要先确认条件，" : "";
        const uncertain =
          /尚|未|愿意|据|有待|拟|传闻|听说|怀疑|猜|示例|可能|讨论|待|草稿|建议|预计|决定前/.test(quote) ||
          ["open", "idea"].includes(f.kind)
            ? "尚未确认，"
            : "";
        const parts = text
          .replace(/^\S+组 \d{4}年.季度 \S+?，/, "")
          .split(/[,，]/)
          .filter(Boolean);
        const detail = (
          parts.length > 1 ? parts.slice(1).join("，") + "，相关背景为" + parts[0] : parts[0] || text
        )
          .replace(/协作方愿意在(.+)试行(.+)/, "$1的$2试点有协作方愿意参与")
          .replace(/(.+?)因(.+?)导致(.+)/, "$1出现$3，原因与$2有关")
          .replace(/(.+?)尚未解决(.+?)影响(.+)/, "$2尚未解决，$3因此受到影响")
          .replace(/合作方(.+?)申请(.+?)截止/, "$2是合作方$1申请的截止时间")
          .replace(/(.+?)申请窗口将于(.+?)截止/, "$1的申请截止时间为$2")
          .replace(/(.+?)愿意(.+?)试行(.+)/, "$1考虑试行$3，范围是$2")
          .replace(/(.+?)正式任命(.+?)担任(.+)/, "$1任命的$3人选为$2")
          .replace(/尚未解决的(.+?)影响(.+)/, "$1尚未解决，$2因此受到影响")
          .replace(/(.+?)的(?:消息|通知)已(?:被)?撤回/, "有关$1的通知已撤回，不能再据此办理")
          .replace(/(.+?)仅限(.+?)$/, "只有$2可以参与$1")
          .replace(/(.+?)通知已撤回/, "$1通知已被撤回")
          .replace(/^尚未确认(.+?)推迟/, "$1是否推迟尚未确认")
          .replace(/(.+?)再次推迟/, "$1又一次延期")
          .replace(/(.+?)上周已卸任(.+)/, "上周起，$1不再担任$2")
          .replace(/正式批准本次(.+?)先写(.+)/, "这次获批的$1须先说明$2")
          .replace(/(.+?)本周截止/, "本周是$1的最后期限")
          .replace(/(.+?)本月即将关闭/, "$1将在本月结束")
          .replace(/(.+?)申请本月截止/, "本月是$1申请的截止时间")
          .replace(/(.+?)已(?:经)?正式(.+)/, "$1正式$2")
          .replace(/^(.+?)（(.+)）$/, "$1，具体为$2");
        return lead + caveats + uncertain + "与" + f.topic + "有关的" + f.attribute + "涉及" + detail;
      });
      return { unit, text: [...new Set(parts)].join("。") + "。" };
    }),
  };
}

// Pure synthetic replies for the cross-source author request. Keep the wording
// distinct from the extraction so tests can tell which text reaches inference.
export function composeReplay(units: Unit[]) {
  const sentences: Record<string, string> = {
    回复确认人数: "陈澈需在周三前回复，确认本批是否按15人上报。",
    上传附件: "附件的上传由周南负责。",
    正式人数: "名册核定的正式12人已列明。",
    候补人数: "另有3名候补人选。",
    候补口径: "本批是否计入候补尚未决定，须由陈澈确认。",
    批准人数: "评审委员会已核准15人的上报口径，其中包括3名候补。",
    上报人数: "本人已回复，按12名正式人选上报，3名候补另列。",
    审批表人数: "审批表所列40人尚未核准。",
    说明书人数: "说明书所列的60人尚未核准。",
    调整说明书: "陈澈仅需把说明书格式调整为二级标题，保留尚未核准的人数。",
    分成比例: "按营业额计提分成，比例为10%。",
  };
  const roster = units.filter((item) =>
    item.facts.every((f) => ["正式人数", "候补人数"].includes(f.attribute))
  );
  const combined = roster.length === 2;
  return {
    paragraphs: units
      .filter((item) => !combined || item !== roster[1])
      .map((item) => {
        if (combined && item === roster[0])
          return { units: roster.map((u) => u.unit), text: "已核对的名册中，正式12人，候补3人。" };
        const { unit, facts } = item;
        const outputs = facts.map((f) => {
          if (f.quote.includes("讨论重启")) return "重启与否尚未决定，王明、李明和赵悦正在讨论。";
          if (f.kind === "appointment" || f.quote.includes("任命")) {
            const role = f.quote.match(/担任(项目负责人|项目协调人)/)?.[1] ?? f.attribute;
            const holder = f.quote.match(/任命(..)/)?.[1] ?? f.value;
            const prefix = /没有/.test(f.quote)
              ? "尚未获任命"
              : /传闻|尚待|拟/.test(f.quote)
                ? "人选尚未确认"
                : "已获任命";
            const time = f.quote.match(/(即日|明年|明日)生效/)?.[0];
            return role + "一职，" + holder + prefix + (time ? "，" + time : "") + "。";
          }
          return sentences[f.attribute];
        });
        return {
          units: [unit],
          text: outputs.every(Boolean)
            ? [...new Set(outputs)].join("")
            : libraryReplay([item]).paragraphs[0].text,
        };
      }),
  };
}
