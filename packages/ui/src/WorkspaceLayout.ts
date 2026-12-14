const RAIL = 0;
const SIDE_MIN = 240;
const CONTENT_MIN = 420;
export const COLLAPSE_WIDTH = 200;

export function workspaceColumns(
  viewport: number,
  collapsed: boolean,
  leftPreference: number,
  rightPreference: number | null,
  docked: boolean
) {
  const available = Math.max(0, viewport - RAIL - 1);
  const leftMax = Math.max(SIDE_MIN, Math.min(480, available - CONTENT_MIN - (docked ? SIDE_MIN : 0)));
  const left = collapsed ? 0 : Math.max(SIDE_MIN, Math.min(leftMax, leftPreference));
  const remaining = available - left - CONTENT_MIN;
  const rightMax = Math.max(SIDE_MIN, Math.min(Math.round(viewport * 0.7), remaining));
  const right = Math.min(rightMax, Math.max(SIDE_MIN, rightPreference ?? Math.round(viewport * 0.4)));
  return { left, leftMax, right, rightMax, canDock: remaining >= SIDE_MIN };
}
