export interface BudgetLine {
  category: string;
  plannedWan: number;
  committedWan: number;
  taxRate?: number;
}

export interface BudgetSummary {
  plannedTotalWan: number;
  committedTotalWan: number;
  remainingTotalWan: number;
  utilizationPct: number;
  estimatedTaxWan: number;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Computes summary metrics for Yunfan 3.0 launch budget tracking.
 * Used as a lightweight coding / diff / checkpoint demo inside the Showcase workspace.
 */
export function summarizeLaunchBudget(lines: readonly BudgetLine[]): BudgetSummary {
  let planned = 0;
  let committed = 0;
  let tax = 0;
  for (const line of lines) {
    planned += line.plannedWan;
    committed += line.committedWan;
    const rate = typeof line.taxRate === "number" && line.taxRate > 0 ? line.taxRate : 0;
    tax += line.committedWan * rate;
  }
  const plannedTotalWan = round2(planned);
  const committedTotalWan = round2(committed);
  const remainingTotalWan = round2(plannedTotalWan - committedTotalWan);
  const utilizationPct = plannedTotalWan > 0 ? round2((committedTotalWan / plannedTotalWan) * 100) : 0;
  return {
    plannedTotalWan,
    committedTotalWan,
    remainingTotalWan,
    utilizationPct,
    estimatedTaxWan: round2(tax),
  };
}
