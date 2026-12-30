// The wire keeps nano-USD as decimal strings, just like ordinary turn charges.
export type ModelBudget = { estimateNusd: string; remainingNusd: string | null };
type Attempt = { stage: string; attempt: number; status: "settled" | "pending" | "not_charged"; amountNusd: string | null };
export type RunCharges = { runId: string; revision: number; attempts: Attempt[]; budget: ModelBudget | null };

const amount = (input: unknown): input is string => typeof input === "string" && /^(0|[1-9][0-9]{0,24})$/.test(input);
export function validBudget(value: unknown): value is ModelBudget {
  const budget = value as ModelBudget;
  return !!budget && amount(budget.estimateNusd) && (budget.remainingNusd === null || amount(budget.remainingNusd));
}
export function parseCharges(value: unknown, id: string): RunCharges {
  const data = value as RunCharges;
  const seen = new Set<string>();
  if (!data || data.runId !== id || !Number.isSafeInteger(data.revision)
    || (data.budget !== null && !validBudget(data.budget)) || !Array.isArray(data.attempts)
    || !data.attempts.every(entry => {
      if (!entry || typeof entry.stage !== "string" || !Number.isSafeInteger(entry.attempt) || entry.attempt < 1) return false;
      const key = entry.stage + "/" + entry.attempt;
      if (seen.has(key)) return false;
      seen.add(key);
      return entry.status === "settled" ? amount(entry.amountNusd)
        : entry.status === "not_charged" ? entry.amountNusd === "0" : entry.status === "pending" && entry.amountNusd === null;
    })) throw new Error("Invalid skill charges");
  return data;
}
export function usd(nusd: string) {
  const digits = nusd.padStart(10, "0"), fraction = digits.slice(-9).replace(/0+$/, "");
  return digits.slice(0, -9) + (fraction ? "." + fraction : "") + " USD";
}
export function chargeTotal(data?: RunCharges) {
  if (!data?.attempts.length) return "";
  if (data.attempts.some(row => row.status === "pending")) return "费用待核对";
  const total = data.attempts.reduce((sum, row) => sum + BigInt(row.amountNusd!), BigInt(0));
  return total ? "已扣 " + usd(String(total)) : "未扣费";
}
export function budgetText(budget: ModelBudget | null | undefined) {
  if (!validBudget(budget)) return "暂时无法估算模型预算";
  return "预计最多占用 " + usd(budget.estimateNusd)
    + (budget.remainingNusd === null ? "" : " · 今日可用 " + usd(budget.remainingNusd));
}
