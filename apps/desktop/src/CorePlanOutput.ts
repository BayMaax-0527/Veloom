import ExcelJS from "exceljs";
import { generateXlsxBuffer } from "../../../packages/shared/src/OfficeDeliverables.js";
import { displayAmount, type ReportValue } from "../../../packages/shared/src/LoomPlanWork.js";
import { check } from "../../../packages/context-loom/src/core/Contracts.js";

const fields = ["对象", "指标", "数值", "单位", "依据"];
const row = (v: ReportValue) => [v.label, v.metric, v.quantity, v.unit, v.source];

export function sheet(rows: ReportValue[]) {
  return generateXlsxBuffer({
    title: "指标核对表",
    sheets: [
      {
        name: "已核对指标",
        headers: fields,
        rows: rows.map(row),
        freezeHeader: true,
        autoFilter: true,
      },
    ],
  });
}

export async function verifySheet(bytes: Buffer, rows: ReportValue[]) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  const [page] = book.worksheets;
  if (
    book.worksheets.length !== 1 ||
    page.name !== "已核对指标" ||
    page.rowCount !== rows.length + 1 ||
    page.columnCount !== fields.length ||
    page.state !== "visible"
  )
    return false;
  return [fields, ...rows.map(row)].every(
    (r, i) =>
      !page.getRow(i + 1).hidden &&
      r.every((value, j) => page.getCell(i + 1, j + 1).value === value && !page.getColumn(j + 1).hidden)
  );
}

const escapeHtml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const fmt = (n: number) => new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 }).format(n);
const styles = `
*{box-sizing:border-box}
body{margin:0;color:#1c3442;background:#fff;font:15px/1.55 system-ui,sans-serif}
main{max-width:1040px;padding:42px 46px;margin:auto}
header{display:flex;align-items:baseline;justify-content:space-between;gap:16px;border-bottom:2px solid #225568}
h1{font-size:26px;line-height:1.35;margin:0 0 16px}
h2{font-size:19px;margin:22px 0 4px}p{margin:0 0 12px;color:#445f70}
.row{display:grid;grid-template-columns:24% minmax(120px,1fr) 25%;align-items:center;gap:12px;padding:6px 0}
strong{text-align:right;font-variant-numeric:tabular-nums}
span,td,h1,strong{overflow-wrap:anywhere}
svg{display:block;width:100%;height:16px}
small{font-size:13px;color:#55717d}
table{width:100%;border-collapse:collapse;text-align:left;font-size:14px;table-layout:fixed}
td,th{vertical-align:top;border-bottom:1px solid #dce5ea;padding:9px 7px}
th{background:#eff6f8}th:last-child{width:34%}
section,tr{break-inside:avoid}
@media(max-width:680px){main{padding:22px 16px}.row{grid-template-columns:27% 1fr 31%;gap:6px}td,th{font-size:12px;padding:5px}}
`;

// No user HTML, links, external assets, JavaScript or source paths. Different
// units/metrics always have separate scales. Do not add unlike amounts.
export function report(title: string, period: string, rows: ReportValue[]) {
  const groups = new Map<string, ReportValue[]>();
  for (const v of rows) {
    const k = JSON.stringify([v.metric, v.unit]);
    const list = groups.get(k) ?? [];
    check(!list.some((x) => x.label === v.label), "同一对象的指标口径有重叠，需先核清");
    list.push(v);
    groups.set(k, list);
  }
  const charts = [...groups.values()]
    .map((values) => {
      const { metric, unit } = values[0];
      const ordered = [...values].sort((a, b) => b.quantity - a.quantity);
      const high = ordered[0],
        low = ordered.at(-1)!;
      const summary =
        ordered.length === 1
          ? high.label + "为 " + displayAmount(high) + "，缺少同口径对照。"
          : high.quantity === low.quantity
            ? "各对象数值相同，均为 " + displayAmount(high) + "。"
            : high.label +
              "最高，" +
              low.label +
              "最低，相差 " +
              fmt(high.quantity - low.quantity) +
              (unit === "%" ? " 个百分点" : unit) +
              "。";
      const min = Math.min(0, low.quantity),
        max = Math.max(0, high.quantity);
      const axis = (100 * -min) / (max - min || 1);
      const bars = ordered
        .map((v) => {
          const n = (100 * (v.quantity - min)) / (max - min || 1);
          return (
            '<div class="row"><span>' +
            escapeHtml(v.label) +
            "</span>" +
            '<svg viewBox="0 0 100 16" preserveAspectRatio="none" aria-hidden="true">' +
            '<rect width="100" height="16" fill="#edf3f5"/><rect x="' +
            Math.min(n, axis) +
            '" width="' +
            Math.abs(n - axis) +
            '" height="16" fill="' +
            (v.quantity < 0 ? "#bc592f" : "#12786b") +
            '"/></svg>' +
            "<strong>" +
            escapeHtml(displayAmount(v)) +
            "</strong></div>"
          );
        })
        .join("");
      return (
        "<section><h2>" +
        escapeHtml(metric) +
        " · " +
        escapeHtml(unit) +
        "</h2><p>" +
        escapeHtml(summary) +
        "</p>" +
        bars +
        "</section>"
      );
    })
    .join("");
  const table = rows
    .map(
      (v) =>
        "<tr>" +
        row(v)
          .map((cell) => "<td>" + escapeHtml(String(cell)) + "</td>")
          .join("") +
        "</tr>"
    )
    .join("");
  return Buffer.from(
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">" +
      '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
      escapeHtml(title) +
      "</title>" +
      "<style>" +
      styles +
      "</style></head><body><main><header><h1>" +
      escapeHtml(title) +
      "</h1><small>" +
      escapeHtml(period) +
      "</small></header>" +
      charts +
      "<h2>数据依据</h2><p>按已核对的同名指标和单位分别比较。未合并不同口径，也未推断变动原因。</p>" +
      "<table><thead><tr>" +
      fields.map((s) => "<th>" + s + "</th>").join("") +
      "</tr></thead><tbody>" +
      table +
      "</tbody></table></main></body></html>",
    "utf8"
  );
}
