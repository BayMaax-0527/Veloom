import assert from "node:assert/strict";
import test from "node:test";
import { summarizeLaunchBudget } from "./BudgetCalc.ts";

test("summarizeLaunchBudget calculates Yunfan 3.0 budget totals accurately", () => {
  const res = summarizeLaunchBudget([
    { category: "主会场与直播", plannedWan: 82, committedWan: 74.5, taxRate: 0.06 },
    { category: "宣传与物料", plannedWan: 46, committedWan: 41, taxRate: 0.06 },
    { category: "机动预留", plannedWan: 132, committedWan: 98.5, taxRate: 0 },
  ]);
  assert.equal(res.plannedTotalWan, 260);
  assert.equal(res.committedTotalWan, 214);
  assert.equal(res.remainingTotalWan, 46);
  assert.equal(res.utilizationPct, 82.31);
  assert.equal(res.estimatedTaxWan, 6.93);
});
