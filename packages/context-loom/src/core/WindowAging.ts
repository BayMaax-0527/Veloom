import { date, iso } from "./Contracts.js";

export const dayMs = 86_400_000;
const span = 30 * dayMs;
export const windowStart = (until: string) => iso(date(until) - span);
